//! M26. Solo el sistema operativo aporta una ruta. El webview decide sobre
//! el último archivo soltado con un identificador de un solo uso.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const LIMIT: u64 = 10 * 1024 * 1024;
const INVALID: &str = "Drop one PDF, DOCX, XLSX, PPTX, ODT, ODS or ODP (up to 10 MiB).";
const FAILED: &str = "Could not copy the document to the assistant box.";

#[derive(Default)]
pub struct PendingDocument(Mutex<Option<(String, PathBuf)>>);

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
        "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" => Ok(ext),
        _ => Err(INVALID),
    }
}

impl PendingDocument {
    pub fn offer(&self, paths: &[PathBuf]) -> Result<(String, String), &'static str> {
        let mut pending = self.0.lock().map_err(|_| FAILED)?;
        *pending = None;
        let [path] = paths else { return Err(INVALID) };
        format(path)?;
        let nonce = id()?;
        let name = path
            .file_name()
            .ok_or(INVALID)?
            .to_string_lossy()
            .into_owned();
        *pending = Some((nonce.clone(), path.clone()));
        Ok((nonce, name))
    }

    pub fn take(&self, nonce: &str) -> Option<PathBuf> {
        let mut pending = self.0.lock().ok()?;
        if pending.as_ref()?.0 != nonce {
            return None;
        }
        pending.take().map(|(_, path)| path)
    }
}

pub fn share(path: &Path, home: &Path) -> Result<String, &'static str> {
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
    let magic: &[u8] = if ext == "pdf" {
        b"%PDF-"
    } else {
        b"PK\x03\x04"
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_latest_drop_once() {
        let pending = PendingDocument::default();
        assert!(pending.offer(&["x.exe".into()]).is_err());
        assert!(pending.offer(&["a.pdf".into(), "b.pdf".into()]).is_err());
        let (old, _) = pending.offer(&["x.pdf".into()]).unwrap();
        let (key, _) = pending.offer(&["y.docx".into()]).unwrap();
        assert!(pending.take(&old).is_none());
        assert_eq!(pending.take(&key).unwrap(), PathBuf::from("y.docx"));
        assert!(pending.take(&key).is_none());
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
