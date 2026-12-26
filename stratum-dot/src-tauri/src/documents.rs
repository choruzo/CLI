//! M26. Solo el sistema operativo aporta una ruta. El webview decide sobre
//! el último lote soltado con un identificador de un solo uso.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const LIMIT: u64 = 10 * 1024 * 1024;
const INVALID: &str =
    "Drop 1–10 files (PDF, PNG, JPEG, DOCX, XLSX, PPTX, ODT, ODS or ODP, up to 10 MiB each).";
const FAILED: &str = "Could not copy the document to the assistant box.";

#[derive(Default)]
pub struct PendingDocument(Mutex<Option<(String, Vec<PathBuf>)>>);

fn id() -> Result<String, &'static str> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| FAILED)?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}

fn format(path: &Path) -> Result<String, &'static str> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .ok_or(INVALID)?
        .to_ascii_lowercase();
    match ext.as_str() {
        "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" | "png" | "jpg" | "jpeg" => {
            Ok(ext)
        }
        _ => Err(INVALID),
    }
}

impl PendingDocument {
    pub fn offer(&self, paths: &[PathBuf]) -> Result<(String, Vec<String>), &'static str> {
        let mut pending = self.0.lock().map_err(|_| FAILED)?;
        *pending = None;
        if !(1..=10).contains(&paths.len()) {
            return Err(INVALID);
        }
        let mut names = Vec::new();
        for path in paths {
            format(path)?;
            names.push(
                path.file_name()
                    .ok_or(INVALID)?
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        let nonce = id()?;
        *pending = Some((nonce.clone(), paths.to_vec()));
        Ok((nonce, names))
    }

    pub fn take(&self, nonce: &str) -> Option<Vec<PathBuf>> {
        let mut pending = self.0.lock().ok()?;
        if pending.as_ref()?.0 != nonce {
            return None;
        }
        pending.take().map(|(_, path)| path)
    }
}

pub fn share_batch(paths: &[PathBuf], home: &Path) -> Result<Vec<String>, &'static str> {
    let dir = home.join(".stratum/companion/exchange");
    let mut created: Vec<String> = Vec::new();
    for path in paths {
        match share(path, home) {
            Ok(name) => created.push(name),
            Err(error) => {
                // Solo los nombres aleatorios creados por esta operación.
                for name in created {
                    let _ = fs::remove_file(dir.join(&name["/exchange/".len()..]));
                }
                return Err(error);
            }
        }
    }
    Ok(created)
}

fn share(path: &Path, home: &Path) -> Result<String, &'static str> {
    let ext = format(path)?;
    let meta = fs::symlink_metadata(path).map_err(|_| FAILED)?;
    if !meta.is_file() || meta.len() > LIMIT {
        return Err(INVALID);
    }
    let mut data = Vec::new();
    File::open(path)
        .map_err(|_| FAILED)?
        .take(LIMIT + 1)
        .read_to_end(&mut data)
        .map_err(|_| FAILED)?;
    let magic: &[u8] = match ext.as_str() {
        "pdf" => b"%PDF-",
        "png" => b"\x89PNG\r\n\x1a\n",
        "jpg" | "jpeg" => b"\xff\xd8\xff",
        _ => b"PK\x03\x04",
    };
    if data.len() as u64 > LIMIT || !data.starts_with(magic) {
        return Err(INVALID);
    }
    let dir = home.join(".stratum").join("companion").join("exchange");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(&dir).map_err(|_| FAILED)?;
    if !fs::symlink_metadata(&dir).map_err(|_| FAILED)?.is_dir() {
        return Err(FAILED);
    }
    let name = format!("document-{}.{ext}", id()?);
    let target = dir.join(&name);
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|_| FAILED)?;
    if file.write_all(&data).is_err() {
        drop(file);
        let _ = fs::remove_file(target);
        return Err(FAILED);
    }
    Ok(format!("/exchange/{name}"))
}

const SAVE_FAILED: &str = "Could not save this document. Check Downloads and try again.";

/// M26.2. La carpeta de copias aprobadas queda fuera de /exchange. El webview
/// solo puede pedir un identificador y nunca decide el nombre de destino.
pub fn download(key: &str, home: &Path, downloads: &Path) -> Result<String, &'static str> {
    let (stem, ext) = key.split_once('.').ok_or(SAVE_FAILED)?;
    if stem.len() != 32
        || !stem
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        || !matches!(
            ext,
            "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp"
        )
    {
        return Err(SAVE_FAILED);
    }
    let dir = home.join(".stratum").join("companion").join("documents");
    let source = dir.join(key);
    if !fs::symlink_metadata(&dir)
        .map_err(|_| SAVE_FAILED)?
        .is_dir()
        || !fs::symlink_metadata(&source)
            .map_err(|_| SAVE_FAILED)?
            .is_file()
    {
        return Err(SAVE_FAILED);
    }
    let mut bytes = Vec::new();
    File::open(source)
        .map_err(|_| SAVE_FAILED)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SAVE_FAILED)?;
    let magic: &[u8] = if ext == "pdf" {
        b"%PDF-"
    } else {
        b"PK\x03\x04"
    };
    if bytes.len() as u64 > LIMIT || !bytes.starts_with(magic) {
        return Err(SAVE_FAILED);
    }
    let name = format!("Stratum-{}.{}", &stem[..8], ext);
    let path = downloads.join(&name);
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|_| SAVE_FAILED)?;
    if file.write_all(&bytes).is_err() {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(SAVE_FAILED);
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_confined_and_exclusive() {
        let home = std::env::temp_dir().join(id().unwrap());
        let dir = home.join(".stratum/companion/documents");
        fs::create_dir_all(&dir).unwrap();
        let key = format!("{}.pdf", id().unwrap());
        fs::write(dir.join(&key), b"%PDF-OK").unwrap();
        for bad in ["../secret.pdf", "bad.pdf", &format!("{key}.exe")] {
            assert!(download(bad, &home, &home).is_err());
        }
        let name = download(&key, &home, &home).unwrap();
        assert_eq!(fs::read(home.join(&name)).unwrap(), b"%PDF-OK");
        fs::write(home.join(&name), b"keep").unwrap();
        assert!(download(&key, &home, &home).is_err());
        assert_eq!(fs::read(home.join(name)).unwrap(), b"keep");
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn image_drop_checks_signature_and_renames() {
        let home = std::env::temp_dir().join(id().unwrap());
        fs::create_dir_all(&home).unwrap();
        for (ext, magic) in [
            ("PNG", b"\x89PNG\r\n\x1a\n".as_slice()),
            ("jpeg", b"\xff\xd8\xff".as_slice()),
            ("jpg", b"\xff\xd8\xff".as_slice()),
        ] {
            let path = home.join(format!("private.{ext}"));
            fs::write(&path, b"PK\x03\x04").unwrap();
            assert!(share(&path, &home).is_err());
            fs::write(&path, magic).unwrap();
            let saved = share(&path, &home).unwrap();
            assert!(!saved.contains("private"));
            assert!(saved.ends_with(&format!(".{}", ext.to_ascii_lowercase())));
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn only_latest_drop_once() {
        let pending = PendingDocument::default();
        assert!(pending.offer(&["x.exe".into()]).is_err());
        assert!(pending.offer(&["a.pdf".into(), "b.exe".into()]).is_err());
        assert!(pending.offer(&vec!["a.pdf".into(); 11]).is_err());
        let (key, names) = pending.offer(&["a.pdf".into(), "b.pdf".into()]).unwrap();
        assert_eq!(names, ["a.pdf", "b.pdf"]);
        assert_eq!(pending.take(&key).unwrap().len(), 2);
        let (old, _) = pending.offer(&["x.pdf".into()]).unwrap();
        let (key, _) = pending.offer(&["y.docx".into()]).unwrap();
        assert!(pending.take(&old).is_none());
        assert_eq!(pending.take(&key).unwrap(), vec![PathBuf::from("y.docx")]);
        assert!(pending.take(&key).is_none());
    }

    #[test]
    fn batch_rolls_back_invalid_second_copy() {
        let home = std::env::temp_dir().join(id().unwrap());
        fs::create_dir(&home).unwrap();
        let paths = [home.join("one.pdf"), home.join("two.pdf")];
        fs::write(&paths[0], b"%PDF-OK").unwrap();
        fs::write(&paths[1], b"bad").unwrap();
        assert!(share_batch(&paths, &home).is_err());
        let dir = home.join(".stratum/companion/exchange");
        assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
        fs::write(&paths[1], b"%PDF-new").unwrap();
        let saved = share_batch(&paths, &home).unwrap();
        assert_eq!(saved.len(), 2);
        for (src, dest) in paths.iter().zip(saved) {
            assert_eq!(
                fs::read(src).unwrap(),
                fs::read(home.join(".stratum/companion").join(&dest[1..])).unwrap()
            );
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn copy_only_valid_with_fresh_name() {
        let home = std::env::temp_dir().join(id().unwrap());
        fs::create_dir(&home).unwrap();
        let src = home.join("private name.PDF");
        fs::write(&src, b"wrong").unwrap();
        assert!(share(&src, &home).is_err());
        File::create(&src).unwrap().set_len(LIMIT + 1).unwrap();
        assert!(share(&src, &home).is_err());
        fs::write(&src, b"%PDF-test").unwrap();
        let name = share(&src, &home).unwrap();
        assert!(name.starts_with("/exchange/document-") && name.ends_with(".pdf"));
        assert!(!name.contains("private"));
        assert_ne!(name, share(&src, &home).unwrap());
        assert_eq!(
            fs::read(home.join(".stratum/companion").join(&name[1..])).unwrap(),
            b"%PDF-test"
        );
        fs::remove_dir_all(home).unwrap();
    }
}
