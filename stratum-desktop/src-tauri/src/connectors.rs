use crate::settings::{CliRunner, ConfirmRequest, Confirmer};
use dot_link::{CommandError, CommandErrorKind};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    action: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    values: BTreeMap<String, String>,
}

fn invalid() -> CommandError {
    CommandError::new(
        CommandErrorKind::Invalid,
        "Solicitud de conector no válida.",
    )
}

fn call(cli: &dyn CliRunner, input: Value) -> Result<Value, CommandError> {
    let output = cli.run(&["connectors", "desktop"], Some(&input.to_string()))
        .map_err(|_| CommandError::new(CommandErrorKind::Unknown, "No se pudo completar la operación. Comprueba la versión de Stratum, la configuración y el estado de la caja. Actualiza el catálogo para verificar el resultado."))?;
    let data: Value = serde_json::from_str(&output.stdout).map_err(|_| invalid())?;
    if !data["connectors"].is_array() || !data["box"].is_string() {
        return Err(invalid());
    }
    Ok(data)
}

pub fn execute(
    cli: &dyn CliRunner,
    gate: &dyn Confirmer,
    request: Request,
) -> Result<Value, CommandError> {
    let Request {
        action,
        id,
        mode,
        values,
    } = request;
    let mode = mode.as_deref().unwrap_or("chat");
    let target = match mode {
        "chat" => "Chat",
        "code" => "Código (todos los proyectos del daemon)",
        _ => return Err(invalid()),
    };
    let (label, key, note) = match action.as_str() {
        "list" => return call(cli, json!({"action":"list"})),
        "start" => (
            "Iniciar las cajas de Stratum".to_owned(),
            "box".to_owned(),
            "Arranca los contenedores del agente y sus conectores.".to_owned(),
        ),
        "enable" | "disable" | "setup" | "check" => {
            let catalog = call(cli, json!({"action":"list"}))?;
            let item = catalog["connectors"]
                .as_array()
                .and_then(|items| items.iter().find(|c| c["id"].as_str() == Some(&id)))
                .ok_or_else(invalid)?;
            let name = item["name"].as_str().ok_or_else(invalid)?;
            let hosts = item["hosts"]
                .as_array()
                .ok_or_else(invalid)?
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ");
            let label = match action.as_str() {
                "setup" => format!("Configurar {name} para Desktop y Dot"),
                "enable" => format!("Activar {name} en {target}"),
                "disable" => format!("Desactivar {name} en {target}"),
                _ => format!("Comprobar el acceso a {name}"),
            };
            let note = if id == "drive" {
                "Google concede lectura de toda la cuenta. Usa una cuenta dedicada."
            } else {
                "Las credenciales se comparten con Dot."
            };
            (label, id.clone(), format!("{note} Servicios: {hosts}"))
        }
        _ => return Err(invalid()),
    };
    gate.confirm(&ConfirmRequest {
        label,
        key,
        old: None,
        new: None,
        note: Some(note),
    })?;
    call(
        cli,
        json!({"action":action,"id":id,"mode":mode,"values":values}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{CliError, CliOutput};

    struct Catalog;
    impl CliRunner for Catalog {
        fn run(&self, args: &[&str], stdin: Option<&str>) -> Result<CliOutput, CliError> {
            assert_eq!(args, ["connectors", "desktop"]);
            assert_eq!(stdin, Some(r#"{"action":"list"}"#));
            Ok(CliOutput { stdout: json!({"box":"running","connectors":[{"id":"google","name":"Google","hosts":["google.com"]}]}).to_string() })
        }
    }

    struct Deny;
    impl Confirmer for Deny {
        fn confirm(&self, req: &ConfirmRequest) -> Result<(), CommandError> {
            assert!(req.label.contains("Google"));
            assert!(!format!("{req:?}").contains("fixture-token"));
            Err(CommandError::new(
                CommandErrorKind::NotConfirmed,
                "Cancelado",
            ))
        }
    }

    #[test]
    fn cancelled_setup_never_sends_or_displays_credentials() {
        let request = serde_json::from_value(
            json!({"action":"setup","id":"google","values":{"client":"fixture-token"}}),
        )
        .unwrap();
        assert_eq!(
            execute(&Catalog, &Deny, request).unwrap_err().kind,
            CommandErrorKind::NotConfirmed
        );
    }

    #[test]
    fn refuses_unknown_service_and_mode() {
        for input in [
            json!({"action":"enable","id":"fake"}),
            json!({"action":"enable","id":"google","mode":"companion"}),
        ] {
            let request = serde_json::from_value(input).unwrap();
            assert_eq!(
                execute(&Catalog, &Deny, request).unwrap_err().kind,
                CommandErrorKind::Invalid
            );
        }
    }
}
