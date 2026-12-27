//! Listas y mapas de Ajustes (`Kind::Collection` de `settings.rs`): qué se
//! enseña de cada uno y qué cambio se le puede hacer.
//!
//! Tres reglas las sostienen, y las tres las impone este fichero, no el webview:
//!
//!  - **Un cambio es una operación sobre un elemento** (añadir este host, quitar
//!    ese destino), nunca la lista nueva entera. Así la ventana de confirmación
//!    puede decir exactamente qué cambia, sin nada escondido tras un «…».
//!  - **Lo que protege solo se refuerza**: a los patrones destructivos y a la
//!    redacción solo se añade, y un comando vigilado solo pasa a una acción más
//!    estricta. Aflojar es de `stratum config`.
//!  - **Los valores de la redacción extra son secretos** (son justo lo que hay que
//!    tapar): el webview recibe el motivo de cada uno y nada más.
//!
//! Todo es puro: `settings.rs` lee, confirma, relee y escribe. Lo que se escribe
//! es siempre la clave entera, conservando lo que no se toca: los ids de modelo
//! llevan puntos y una ruta no los puede nombrar.

use crate::settings::pure_env_ref;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

/// Qué clase de lista o mapa es, y por tanto qué operaciones admite.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// `tools.webFetch.allowHosts`: añadir y quitar.
    Hosts,
    /// `environments.<n>.match`: añadir y quitar, sin dejarla vacía.
    Targets,
    /// `tools.destructivePatterns`: solo añadir.
    Patterns,
    /// `tools.guardedCommands`: solo endurecer.
    Guards,
    /// `tools.redaction.extraPatterns`: solo añadir, sin enseñar los valores.
    Redaction,
    /// `provider.providers.<alias>.models`: ventana y visión de cada modelo.
    Models,
}

impl Shape {
    pub fn name(self) -> &'static str {
        match self {
            Shape::Hosts | Shape::Targets => "list",
            Shape::Patterns => "addList",
            Shape::Guards => "guards",
            Shape::Redaction => "redaction",
            Shape::Models => "models",
        }
    }
}

const MAX_ITEMS: usize = 100;
/// El tope del esquema de la CLI.
const MAX_REDACTIONS: usize = 50;
const MAX_CONTEXT: i64 = 100_000_000;
const COORDINATES: &[&str] = &["pixels", "norm1000"];

const NOT_UNDERSTOOD: &str =
    "Tiene un valor que este editor no entiende: edítalo con `stratum config`.";
const OLD_CLI: &str =
    "Tu CLI de Stratum no dice con qué reglas de serie empieza: actualízala para editarlo desde aquí.";

// ---------------------------------------------------------------------------
// Lo que ve el webview
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardRule {
    pub key: String,
    pub label: String,
    pub action: String,
    /// Las acciones más estrictas que la vigente: lo único a lo que se puede pasar.
    pub stricter: Vec<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRow {
    pub id: String,
    pub context_window: Option<i64>,
    pub vision: Option<String>,
    pub reasoning_effort: Option<String>,
    /// Tiene precio, que se conserva y se edita con `stratum config`.
    pub priced: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CollectionView {
    List {
        items: Vec<String>,
    },
    Guards {
        rules: Vec<GuardRule>,
    },
    /// El motivo de cada valor que se tapa. Nunca el valor.
    Redaction {
        reasons: Vec<String>,
    },
    Models {
        models: Vec<ModelRow>,
    },
}

/// Lo que hay ahora, o por qué no se puede editar desde aquí.
pub fn view(shape: Shape, raw: Option<&Value>, default: &Value) -> Result<CollectionView, String> {
    match shape {
        Shape::Hosts | Shape::Targets | Shape::Patterns => Ok(CollectionView::List {
            items: strings(shape, raw, default)?,
        }),
        Shape::Guards => Ok(CollectionView::Guards {
            rules: guard_rules(raw, default)?,
        }),
        Shape::Redaction => Ok(CollectionView::Redaction {
            reasons: redactions(raw)?.into_iter().map(|(_, r)| r).collect(),
        }),
        Shape::Models => Ok(CollectionView::Models {
            models: models(raw)?
                .iter()
                .map(|(id, entry)| model_row(id, entry))
                .collect::<Result<_, _>>()?,
        }),
    }
}

/// La lista efectiva: la del fichero sustituye a la de serie, no se suma.
fn strings(shape: Shape, raw: Option<&Value>, default: &Value) -> Result<Vec<String>, String> {
    let source = match raw {
        Some(v) => v,
        None if default.is_array() => default,
        // Sin saber los patrones de serie, escribir la lista los borraría.
        None if shape == Shape::Patterns => return Err(OLD_CLI.into()),
        None => return Ok(Vec::new()),
    };
    source
        .as_array()
        .and_then(|l| l.iter().map(|v| v.as_str().map(str::to_string)).collect())
        .ok_or_else(|| NOT_UNDERSTOOD.into())
}

fn redactions(raw: Option<&Value>) -> Result<Vec<(String, String)>, String> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    raw.as_array()
        .and_then(|l| {
            l.iter()
                .map(|e| {
                    let text = |k: &str| e.get(k)?.as_str().map(str::to_string);
                    Some((text("value")?, text("reason")?))
                })
                .collect()
        })
        .ok_or_else(|| NOT_UNDERSTOOD.into())
}

fn models(raw: Option<&Value>) -> Result<Map<String, Value>, String> {
    match raw {
        None => Ok(Map::new()),
        Some(Value::Object(map)) => Ok(map.clone()),
        Some(_) => Err(NOT_UNDERSTOOD.into()),
    }
}

fn model_row(id: &str, entry: &Value) -> Result<ModelRow, String> {
    let entry = entry.as_object().ok_or(NOT_UNDERSTOOD)?;
    let context_window = match entry.get("contextWindow") {
        None => None,
        Some(v) => Some(v.as_i64().ok_or(NOT_UNDERSTOOD)?),
    };
    let vision = match entry.get("vision") {
        None => None,
        Some(v) => Some(
            v.get("coordinates")
                .and_then(Value::as_str)
                .ok_or(NOT_UNDERSTOOD)?
                .to_string(),
        ),
    };
    Ok(ModelRow {
        id: id.to_string(),
        context_window,
        vision,
        reasoning_effort: entry
            .get("reasoningEffort")
            .map(|v| v.as_str().map(String::from).ok_or(NOT_UNDERSTOOD))
            .transpose()?,
        priced: entry.contains_key("pricing"),
    })
}

// ---------------------------------------------------------------------------
// Comandos vigilados
// ---------------------------------------------------------------------------

/// De la más laxa a la más estricta.
const ACTIONS: &[(&str, &str)] = &[
    ("allow", "permitir"),
    ("confirm", "confirmar"),
    ("confirm-always", "confirmar siempre"),
    ("block", "bloquear"),
];

/// Cómo se llama cada regla. Las que hay, y con qué acción, lo dice la CLI: una
/// que no esté aquí sale igual, con su clave.
const GUARD_LABELS: &[(&str, &str)] = &[
    ("gitPush", "git push"),
    ("gitPushForce", "git push forzado"),
    ("gitResetHard", "git reset --hard"),
    ("gitRebase", "git rebase"),
    ("gitBranchDeleteForce", "git branch -D"),
    ("gitCleanForce", "git clean -f"),
    ("npmPublish", "npm publish"),
    ("dockerPrune", "docker prune"),
    ("curlPipeShell", "Bajar un script y ejecutarlo"),
    ("shellDetach", "Dejar un proceso suelto"),
];

fn strictness(action: &str) -> Option<usize> {
    ACTIONS.iter().position(|(a, _)| *a == action)
}

fn action_label(action: &str) -> &'static str {
    strictness(action).map_or("", |i| ACTIONS[i].1)
}

fn guard_label(key: &str) -> String {
    GUARD_LABELS
        .iter()
        .find(|(k, _)| *k == key)
        .map_or_else(|| key.to_string(), |(_, l)| l.to_string())
}

fn guard_rules(raw: Option<&Value>, default: &Value) -> Result<Vec<GuardRule>, String> {
    let defaults = default
        .as_object()
        .filter(|d| !d.is_empty())
        .ok_or(OLD_CLI)?;
    let file = match raw {
        None => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => return Err(NOT_UNDERSTOOD.into()),
    };
    let mut rules = Vec::new();
    for (key, default) in defaults {
        let action = file
            .and_then(|f| f.get(key))
            .unwrap_or(default)
            .as_str()
            .ok_or(NOT_UNDERSTOOD)?;
        let level = strictness(action).ok_or(NOT_UNDERSTOOD)?;
        rules.push(GuardRule {
            key: key.clone(),
            label: guard_label(key),
            action: action.to_string(),
            stricter: ACTIONS[level + 1..].iter().map(|(a, _)| *a).collect(),
        });
    }
    let order = |key: &str| {
        GUARD_LABELS
            .iter()
            .position(|(k, _)| *k == key)
            .unwrap_or(usize::MAX)
    };
    rules.sort_by_key(|r| order(&r.key));
    Ok(rules)
}

// ---------------------------------------------------------------------------
// Un cambio
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
enum ListOp {
    Add(String),
    Remove(String),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GuardOp {
    guard: String,
    action: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RedactionOp {
    value: String,
    reason: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelInput {
    id: String,
    context_window: Option<i64>,
    vision: Option<String>,
    reasoning_effort: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
enum ModelOp {
    Set(ModelInput),
    Remove(String),
}

/// Un cambio listo para confirmar y escribir.
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    /// Lo que se escribe en la clave, entera.
    pub after: Value,
    /// Para la ventana: qué hay y qué se hace, dicho entero.
    pub old: Option<String>,
    pub new: String,
    pub note: Option<String>,
    /// Lo que no puede salir en un mensaje de error.
    pub secrets: Vec<String>,
}

fn joined(items: &[String]) -> String {
    if items.is_empty() {
        "(ninguno)".into()
    } else {
        items.join(", ")
    }
}

/// Cómo se enseña una lista del fichero en la ventana de confirmación.
pub fn display_list(value: &Value) -> Option<String> {
    let items = value.as_array()?;
    Some(joined(
        &items
            .iter()
            .map(|v| v.as_str().unwrap_or("?").to_string())
            .collect::<Vec<_>>(),
    ))
}

/// Qué escribir para hacer `op`, o `None` si ya está así. `Err` lleva lo que se
/// le dice a la persona; nunca un valor de la redacción.
pub fn plan(
    shape: Shape,
    op: &Value,
    raw: Option<&Value>,
    default: &Value,
) -> Result<Option<Plan>, String> {
    match shape {
        Shape::Hosts | Shape::Targets | Shape::Patterns => plan_list(shape, op, raw, default),
        Shape::Guards => plan_guard(op, raw, default),
        Shape::Redaction => plan_redaction(op, raw),
        Shape::Models => plan_model(op, raw),
    }
}

fn parse<T: serde::de::DeserializeOwned>(op: &Value) -> Result<T, String> {
    // Sin el detalle de serde: podría repetir lo escrito.
    serde_json::from_value(op.clone()).map_err(|_| "Ese cambio no se entiende.".into())
}

fn plan_list(
    shape: Shape,
    op: &Value,
    raw: Option<&Value>,
    default: &Value,
) -> Result<Option<Plan>, String> {
    let now = strings(shape, raw, default)?;
    let mut after = now.clone();
    let (new, note) = match parse(op)? {
        ListOp::Add(text) => {
            let item = check_item(shape, &text)?;
            if now.contains(&item) {
                return Ok(None);
            }
            if now.len() >= MAX_ITEMS {
                return Err(format!("Ya hay {MAX_ITEMS}: no caben más."));
            }
            let note = match shape {
                Shape::Hosts => "web_fetch podrá entrar ahí aunque sea este equipo o tu red local.",
                Shape::Targets => "Lo que encaje pasa a tratarse con las reglas de este entorno.",
                _ => "Desde Desktop no se puede quitar: se quita con «stratum config».",
            };
            let new = format!("Añadir «{item}»");
            after.push(item);
            (new, note)
        }
        ListOp::Remove(item) => {
            if shape == Shape::Patterns {
                return Err(
                    "Quitar un patrón baja la protección: hazlo con `stratum config`.".into(),
                );
            }
            if !now.contains(&item) {
                return Err("Eso ya no está en la lista.".into());
            }
            after.retain(|i| *i != item);
            if shape == Shape::Targets && after.is_empty() {
                return Err("Un entorno necesita al menos un destino: añade antes otro.".into());
            }
            let note = match shape {
                Shape::Targets => "Lo que encajaba deja de tener las reglas de este entorno.",
                _ => "web_fetch deja de poder entrar ahí si es una dirección privada.",
            };
            (format!("Quitar «{item}»"), note)
        }
    };
    Ok(Some(Plan {
        after: json!(after),
        old: Some(joined(&now)),
        new,
        note: Some(note.into()),
        secrets: Vec::new(),
    }))
}

fn check_item(shape: Shape, text: &str) -> Result<String, String> {
    let item = text.trim();
    let ok = match shape {
        Shape::Hosts => is_host(item),
        Shape::Targets => is_target(item),
        _ => !item.is_empty() && item.chars().count() <= 100 && !item.chars().any(char::is_control),
    };
    if ok {
        return Ok(item.to_string());
    }
    Err(match shape {
        Shape::Hosts => {
            "Escribe un host, con puerto si hace falta: localhost:3000, *.corp.example, [::1]:8080."
        }
        Shape::Targets => {
            "Escribe un destino: local, ssh:<alias>, container:<nombre>, o un patrón con * y ?."
        }
        _ => "Escribe una palabra o una orden de hasta 100 caracteres.",
    }
    .into())
}

/// `host`, `host:puerto`, `*.dominio`, `[::1]`, `[::1]:puerto`: lo que entiende
/// `isAllowedHost` de la CLI. Sin esquema, ruta ni un `*` suelto.
fn is_host(text: &str) -> bool {
    if text.len() > 253 {
        return false;
    }
    let port = |p: &str| {
        !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) && p.parse::<u16>().is_ok()
    };
    if let Some(rest) = text.strip_prefix('[') {
        let Some((inside, after)) = rest.split_once(']') else {
            return false;
        };
        return inside.parse::<std::net::Ipv6Addr>().is_ok()
            && (after.is_empty() || after.strip_prefix(':').is_some_and(port));
    }
    let host = match text.split_once(':') {
        Some((host, p)) if port(p) => host,
        Some(_) => return false,
        None => text,
    };
    let host = host.strip_prefix("*.").unwrap_or(host);
    host.split('.').all(|label| {
        !label.is_empty()
            && label
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    })
}

/// Un destino de `exec` o un patrón que pueda casar con alguno.
fn is_target(text: &str) -> bool {
    let plain = !text.is_empty()
        && text.len() <= 128
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.:@/*?".contains(c));
    let named = |prefix: &str| text.strip_prefix(prefix).is_some_and(|n| !n.is_empty());
    plain
        && (text == "local"
            || named("ssh:")
            || named("container:")
            || text.contains('*')
            || text.contains('?'))
}

fn plan_guard(op: &Value, raw: Option<&Value>, default: &Value) -> Result<Option<Plan>, String> {
    let op: GuardOp = parse(op)?;
    let rules = guard_rules(raw, default)?;
    let rule = rules
        .iter()
        .find(|r| r.key == op.guard)
        .ok_or("Ese comando vigilado no existe.")?;
    if op.action == rule.action {
        return Ok(None);
    }
    if !rule.stricter.contains(&op.action.as_str()) {
        return Err("Desde aquí solo se endurece: para aflojarlo usa `stratum config`.".into());
    }
    let mut after = raw.and_then(Value::as_object).cloned().unwrap_or_default();
    after.insert(op.guard.clone(), json!(op.action));
    let say = |action: &str| format!("{}: {}", rule.label, action_label(action));
    Ok(Some(Plan {
        after: Value::Object(after),
        old: Some(say(&rule.action)),
        new: say(&op.action),
        note: Some("Desde Desktop no se puede aflojar: se hace con «stratum config».".into()),
        secrets: Vec::new(),
    }))
}

fn plan_redaction(op: &Value, raw: Option<&Value>) -> Result<Option<Plan>, String> {
    let op: RedactionOp = parse(op)?;
    let now = redactions(raw)?;
    let reason = op.reason.trim();
    let len = op.value.chars().count();
    if !(4..=512).contains(&len) || op.value.chars().any(char::is_control) {
        return Err(
            "El texto que hay que ocultar tiene que tener entre 4 y 512 caracteres.".into(),
        );
    }
    if reason.is_empty()
        || reason.chars().count() > 80
        || reason
            .chars()
            .any(|c| c.is_control() || c == '[' || c == ']')
    {
        return Err("El motivo tiene que tener entre 1 y 80 caracteres, sin corchetes.".into());
    }
    // Quien pega lo mismo en los dos campos lo dejaría a la vista en cada marca.
    if reason.contains(&op.value) {
        return Err("El motivo se enseña: no puede llevar el texto que hay que ocultar.".into());
    }
    if now.len() >= MAX_REDACTIONS {
        return Err(format!("Ya hay {MAX_REDACTIONS}: no caben más."));
    }
    // Lo guardado se conserva tal cual, con cualquier campo que no conozcamos.
    let mut after = raw.and_then(Value::as_array).cloned().unwrap_or_default();
    after.push(json!({ "value": op.value, "reason": reason }));
    let hidden = match pure_env_ref(&op.value) {
        Some(var) => format!("Se leerá de la variable de entorno {var}."),
        None => "El texto no se muestra.".to_string(),
    };
    let mut secrets: Vec<String> = now.iter().map(|(v, _)| v.clone()).collect();
    secrets.push(op.value.clone());
    Ok(Some(Plan {
        after: Value::Array(after),
        old: Some(match now.len() {
            0 => "(ninguno)".into(),
            1 => "1 texto".into(),
            n => format!("{n} textos"),
        }),
        new: format!("Añadir un texto que se verá como [redacted: {reason}]"),
        note: Some(format!(
            "{hidden} Desde Desktop no se puede quitar: se quita con «stratum config»."
        )),
        secrets,
    }))
}

/// Un id de modelo: llano y visible, con los signos que usan los backends.
fn is_model_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.chars().all(|c| c.is_ascii_graphic())
        && !matches!(id, "__proto__" | "constructor" | "prototype")
}

fn describe_model(row: &ModelRow) -> String {
    let mut parts = Vec::new();
    if let Some(n) = row.context_window {
        parts.push(format!("ventana de {n} tokens"));
    }
    if let Some(v) = &row.vision {
        parts.push(format!("ve imágenes (coordenadas {v})"));
    }
    if let Some(level) = &row.reasoning_effort {
        parts.push(format!("razonamiento {level}"));
    }
    if row.priced {
        parts.push("con precio".into());
    }
    if parts.is_empty() {
        parts.push("sin ajustes".into());
    }
    format!("{}: {}", row.id, parts.join(", "))
}

fn plan_model(op: &Value, raw: Option<&Value>) -> Result<Option<Plan>, String> {
    let mut after = models(raw)?;
    match parse(op)? {
        ModelOp::Set(input) => {
            let before = after.get(&input.id).cloned();
            if before.is_none() && !is_model_id(&input.id) {
                return Err("Ese nombre de modelo no es válido: escríbelo como lo llama el servidor, sin espacios.".into());
            }
            if before.is_none() && after.len() >= MAX_ITEMS {
                return Err(format!("Ya hay {MAX_ITEMS}: no caben más."));
            }
            if input
                .context_window
                .is_some_and(|n| !(1..=MAX_CONTEXT).contains(&n))
            {
                return Err(format!(
                    "La ventana tiene que estar entre 1 y {MAX_CONTEXT}."
                ));
            }
            if input
                .vision
                .as_deref()
                .is_some_and(|v| !COORDINATES.contains(&v))
            {
                return Err("Las coordenadas no son una de las opciones.".into());
            }
            let old = before
                .as_ref()
                .map(|e| model_row(&input.id, e))
                .transpose()?;
            // Se conserva lo que este formulario no edita (el precio).
            let mut entry = before
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            match input.context_window {
                Some(n) => entry.insert("contextWindow".into(), json!(n)),
                None => entry.remove("contextWindow"),
            };
            match &input.vision {
                Some(v) => entry.insert("vision".into(), json!({ "coordinates": v })),
                None => entry.remove("vision"),
            };
            match input.reasoning_effort.as_deref() {
                Some(level @ ("none" | "minimal" | "low" | "medium" | "high" | "xhigh")) => {
                    entry.insert("reasoningEffort".into(), json!(level));
                }
                Some(_) => return Err("Nivel de razonamiento desconocido.".into()),
                None => {
                    entry.remove("reasoningEffort");
                }
            }
            if entry.is_empty() && before.is_none() {
                return Err("Indica la ventana, la visión o el nivel de razonamiento.".into());
            }
            let entry = Value::Object(entry);
            if before.as_ref() == Some(&entry) {
                return Ok(None);
            }
            let new = describe_model(&model_row(&input.id, &entry)?);
            after.insert(input.id, entry);
            Ok(Some(Plan {
                after: Value::Object(after),
                old: Some(old.as_ref().map_or("(sin ajustes)".into(), describe_model)),
                new,
                note: input.vision.is_some().then(|| {
                    "Declara que ve imágenes solo si es cierto: recibirá capturas de pantalla y fotos."
                        .into()
                }),
                secrets: Vec::new(),
            }))
        }
        ModelOp::Remove(id) => {
            let Some(entry) = after.get(&id) else {
                return Err("Ese modelo ya no tiene ajustes.".into());
            };
            let row = model_row(&id, entry)?;
            let old = describe_model(&row);
            after.remove(&id);
            Ok(Some(Plan {
                after: Value::Object(after),
                old: Some(old),
                new: format!("Quitar los ajustes de «{id}»"),
                note: row
                    .priced
                    .then(|| "También se pierde su precio.".to_string()),
                secrets: Vec::new(),
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after(shape: Shape, op: Value, raw: Option<Value>, default: Value) -> Value {
        plan(shape, &op, raw.as_ref(), &default)
            .unwrap()
            .expect("hay cambio")
            .after
    }

    fn refused(shape: Shape, op: Value, raw: Option<Value>, default: Value) -> String {
        plan(shape, &op, raw.as_ref(), &default).unwrap_err()
    }

    #[test]
    fn los_hosts_se_anaden_y_se_quitan_de_uno_en_uno() {
        let raw = Some(json!(["a.example"]));
        assert_eq!(
            after(
                Shape::Hosts,
                json!({ "add": " localhost:3000 " }),
                raw.clone(),
                json!([])
            ),
            json!(["a.example", "localhost:3000"])
        );
        assert_eq!(
            after(
                Shape::Hosts,
                json!({ "remove": "a.example" }),
                raw.clone(),
                json!([])
            ),
            json!([])
        );
        // Ya está: no hay nada que escribir.
        let same = plan(
            Shape::Hosts,
            &json!({ "add": "a.example" }),
            raw.as_ref(),
            &json!([]),
        );
        assert_eq!(same, Ok(None));
        // La lista entera, dos cosas a la vez u otra forma no son un cambio.
        for op in [
            json!(["*"]),
            json!("a"),
            json!({}),
            json!({ "add": "a", "remove": "b" }),
            json!({ "replace": ["a"] }),
            json!({ "add": ["a"] }),
        ] {
            refused(Shape::Hosts, op, raw.clone(), json!([]));
        }
    }

    #[test]
    fn solo_entra_lo_que_la_cli_entiende_como_host() {
        for ok in [
            "localhost",
            "localhost:3000",
            "192.168.1.71:4000",
            "*.corp.example",
            "[::1]",
            "[::1]:8080",
        ] {
            assert!(is_host(ok), "{ok}");
        }
        for bad in [
            "",
            "*",
            "*.",
            "http://a.example",
            "a.example/x",
            "a b",
            "a:0x1",
            "a:99999",
            "a:",
            "a.*.b",
            "::1",
            "[::1",
            "[x]",
            "a..b",
            "u@a",
            "[::1]8080",
        ] {
            assert!(!is_host(bad), "{bad}");
        }
    }

    #[test]
    fn un_entorno_no_se_queda_sin_destinos() {
        let raw = Some(json!(["ssh:prod"]));
        assert!(refused(
            Shape::Targets,
            json!({ "remove": "ssh:prod" }),
            raw.clone(),
            Value::Null
        )
        .contains("al menos un destino"));
        assert_eq!(
            after(
                Shape::Targets,
                json!({ "add": "ssh:prod-*" }),
                raw,
                Value::Null
            ),
            json!(["ssh:prod", "ssh:prod-*"])
        );
        for ok in ["local", "ssh:a", "container:box", "*prod*", "ssh:web?"] {
            assert!(is_target(ok), "{ok}");
        }
        for bad in ["", "prod", "ssh:", "container:", "ssh:a b", "ssh:a\n"] {
            assert!(!is_target(bad), "{bad}");
        }
    }

    #[test]
    fn a_los_patrones_solo_se_anade_y_se_conservan_los_de_serie() {
        let default = json!(["rm", "DROP"]);
        assert_eq!(
            after(
                Shape::Patterns,
                json!({ "add": "kubectl delete" }),
                None,
                default.clone()
            ),
            json!(["rm", "DROP", "kubectl delete"])
        );
        // La del fichero sustituye a la de serie: se parte de ella.
        assert_eq!(
            after(
                Shape::Patterns,
                json!({ "add": "x" }),
                Some(json!(["rm"])),
                default.clone()
            ),
            json!(["rm", "x"])
        );
        assert!(
            refused(Shape::Patterns, json!({ "remove": "rm" }), None, default)
                .contains("baja la protección")
        );
        // Sin saber los de serie, no se escribe: se perderían.
        assert_eq!(
            refused(Shape::Patterns, json!({ "add": "x" }), None, Value::Null),
            OLD_CLI
        );
    }

    #[test]
    fn un_comando_vigilado_solo_se_endurece() {
        let default = json!({ "gitPush": "confirm", "npmPublish": "block" });
        let raw = Some(json!({ "gitRebase": "allow", "gitPush": "confirm-always" }));
        assert_eq!(
            after(
                Shape::Guards,
                json!({ "guard": "gitPush", "action": "block" }),
                raw.clone(),
                default.clone()
            ),
            json!({ "gitRebase": "allow", "gitPush": "block" })
        );
        // Aflojar respecto a lo vigente, no a lo de serie.
        for (guard, action) in [
            ("gitPush", "confirm"),
            ("gitPush", "allow"),
            ("npmPublish", "confirm-always"),
            ("npmPublish", "otra"),
            ("noExiste", "block"),
            ("__proto__", "block"),
        ] {
            refused(
                Shape::Guards,
                json!({ "guard": guard, "action": action }),
                raw.clone(),
                default.clone(),
            );
        }
        let same = json!({ "guard": "npmPublish", "action": "block" });
        assert_eq!(plan(Shape::Guards, &same, raw.as_ref(), &default), Ok(None));
        // Una CLI que no dice sus acciones de serie: no se sabe qué sería aflojar.
        assert_eq!(
            refused(
                Shape::Guards,
                json!({ "guard": "gitPush", "action": "block" }),
                None,
                json!({})
            ),
            OLD_CLI
        );
    }

    #[test]
    fn la_redaccion_se_anade_sin_ensenar_ningun_valor() {
        let raw = Some(json!([{ "value": "VIEJO-SECRETO", "reason": "cliente" }]));
        let view = view(Shape::Redaction, raw.as_ref(), &Value::Null).unwrap();
        let text = serde_json::to_string(&view).unwrap();
        assert!(text.contains("cliente") && !text.contains("VIEJO"));
        let op = json!({ "value": "NUEVO-SECRETO", "reason": " proyecto " });
        let plan = plan(Shape::Redaction, &op, raw.as_ref(), &Value::Null)
            .unwrap()
            .unwrap();
        assert_eq!(
            plan.after[1],
            json!({ "value": "NUEVO-SECRETO", "reason": "proyecto" })
        );
        assert_eq!(plan.after[0]["value"], "VIEJO-SECRETO");
        let shown = format!("{:?} {} {:?}", plan.old, plan.new, plan.note);
        assert!(!shown.contains("SECRETO"), "{shown}");
        assert_eq!(plan.secrets, ["VIEJO-SECRETO", "NUEVO-SECRETO"]);
        for (value, reason) in [
            ("abc", "corto"),
            ("SECRETO-1", ""),
            ("SECRETO-1", "a]b"),
            ("SECRETO-1", "es SECRETO-1"),
            ("SECRETO\n1", "x"),
        ] {
            let error = refused(
                Shape::Redaction,
                json!({ "value": value, "reason": reason }),
                None,
                Value::Null,
            );
            assert!(!error.contains("SECRETO"));
        }
        let error = refused(
            Shape::Redaction,
            json!({ "value": 7, "reason": "SECRETO" }),
            None,
            Value::Null,
        );
        assert!(!error.contains("SECRETO"));
    }

    #[test]
    fn un_modelo_con_puntos_y_barras_se_edita_sin_perder_su_precio() {
        let raw = Some(json!({
            "org/qwen3.6:9b": { "contextWindow": 8, "pricing": { "input": 1, "output": 2 } },
            "otro": { "vision": { "coordinates": "pixels" } },
        }));
        let op = json!({ "set": { "id": "org/qwen3.6:9b", "contextWindow": null, "vision": "norm1000" } });
        let out = after(Shape::Models, op, raw.clone(), Value::Null);
        assert_eq!(
            out["org/qwen3.6:9b"],
            json!({ "pricing": { "input": 1, "output": 2 }, "vision": { "coordinates": "norm1000" } })
        );
        assert_eq!(out["otro"], raw.as_ref().unwrap()["otro"]);
        let op = json!({ "remove": "org/qwen3.6:9b" });
        let plan = plan(Shape::Models, &op, raw.as_ref(), &Value::Null)
            .unwrap()
            .unwrap();
        assert!(plan.after.get("org/qwen3.6:9b").is_none());
        assert!(plan.note.unwrap().contains("precio"));
        for set in [
            json!({ "id": "", "contextWindow": 8, "vision": null }),
            json!({ "id": "nuevo", "reasoningEffort": "invalid" }),
            json!({ "id": "a b", "contextWindow": 8, "vision": null }),
            json!({ "id": "__proto__", "contextWindow": 8, "vision": null }),
            json!({ "id": "nuevo", "contextWindow": null, "vision": null }),
            json!({ "id": "nuevo", "contextWindow": 0, "vision": null }),
            json!({ "id": "nuevo", "contextWindow": 8, "vision": "otra" }),
            json!({ "id": "nuevo", "contextWindow": 8, "vision": null, "pricing": {} }),
        ] {
            refused(
                Shape::Models,
                json!({ "set": set }),
                raw.clone(),
                Value::Null,
            );
        }
    }

    #[test]
    fn lo_que_no_se_entiende_se_bloquea() {
        for (shape, raw) in [
            (Shape::Hosts, json!("a")),
            (Shape::Hosts, json!([1])),
            (Shape::Guards, json!(["x"])),
            (Shape::Guards, json!({ "gitPush": "quizá" })),
            (Shape::Redaction, json!([{ "value": "abcd" }])),
            (Shape::Models, json!({ "m": 3 })),
        ] {
            let default = json!({ "gitPush": "confirm" });
            assert!(
                view(shape, Some(&raw), &default).is_err(),
                "{shape:?} {raw}"
            );
        }
    }

    #[test]
    fn reasoning_is_optional_and_preserves_pricing() {
        let raw = json!({"org/m": {"pricing": {"input": 1}}});
        let set = |level: Value| json!({"set":{"id":"org/m","reasoningEffort":level}});
        let updated = after(
            Shape::Models,
            set(json!("none")),
            Some(raw.clone()),
            Value::Null,
        );
        assert_eq!(updated["org/m"]["reasoningEffort"], "none");
        assert_eq!(
            after(Shape::Models, set(Value::Null), Some(updated), Value::Null),
            raw
        );
    }
}
