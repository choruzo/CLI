import { useEffect, useRef, useState } from "react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import type {
  ConnectorCatalog,
  ConnectorRequest,
  NativeBridge,
} from "../../ipc/native";
import { SECRET_INPUT_PROPS } from "./SettingsEditor";
import "./connectors.css";

const boxLabels = {
  running: "En marcha",
  stopped: "Detenida",
  absent: "Sin crear",
  unavailable: "No disponible",
};
const checks = {
  ok: "Acceso verificado",
  auth: "Revisa las credenciales",
  unreachable: "Servicio inaccesible",
  error: "No se pudo verificar el acceso",
};
const icons: Record<string, string> = {
  aemet: "☂",
  "open-meteo": "☀",
  crtm: "⇄",
  renfe: "⇥",
  google: "G",
  drive: "△",
  grocy: "▦",
  "home-assistant": "⌂",
};

export function ConnectorsPanel({
  native,
  onClose,
}: {
  native: Pick<NativeBridge, "connectors">;
  onClose: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useFocusTrap(ref);
  const [data, setData] = useState<ConnectorCatalog>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState("");
  const sequence = useRef(0);

  async function send(request: ConnectorRequest, name = "") {
    const seq = ++sequence.current;
    setBusy(true);
    setNote(
      request.action === "setup"
        ? "Confirma la configuración y completa la autorización si se abre el navegador."
        : "",
    );
    try {
      const result = await native.connectors(request);
      if (seq !== sequence.current) return;
      setData(result);
      setEditing("");
      setNote(
        result.check
          ? name + " · " + checks[result.check]
          : request.action === "setup"
            ? name + " · Configuración guardada"
            : "",
      );
    } catch (error) {
      if (seq !== sequence.current) return;
      setNote(
        (error as { kind?: string })?.kind === "notConfirmed"
          ? "Operación cancelada."
          : "No se pudo completar la operación. Comprueba que la CLI esté actualizada y vuelve a cargar el catálogo.",
      );
    } finally {
      if (seq === sequence.current) setBusy(false);
    }
  }

  useEffect(() => {
    ref.current?.focus();
    void send({ action: "list" });
    return () => {
      sequence.current++;
    };
  }, [native]);

  return (
    <div className="settings-layer">
      <div
        className="settings-layer__scrim"
        aria-hidden="true"
        onMouseDown={onClose}
      />
      <section
        className="settings"
        role="dialog"
        aria-modal="true"
        aria-label="Conectores"
        ref={ref}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="settings__header">
          <div className="settings__heading">
            <h2 className="settings__title">Conectores</h2>
            <p className="settings__path">
              Credenciales compartidas con Dot · Activación independiente por
              modo
            </p>
          </div>
          <button className="icon-button" aria-label="Cerrar" onClick={onClose}>
            ×
          </button>
        </header>
        <div className="connector-body">
          <div className="connector-row">
            <strong>
              {data
                ? "Caja de conectores · " + boxLabels[data.box]
                : "Catálogo"}
            </strong>
            {data && (data.box === "absent" || data.box === "stopped") && (
              <button
                className="button"
                disabled={busy}
                onClick={() => void send({ action: "start" })}
              >
                Iniciar cajas
              </button>
            )}
            <button
              className="button"
              disabled={busy}
              onClick={() => void send({ action: "list" })}
            >
              {busy ? "Procesando…" : "Actualizar"}
            </button>
          </div>
          <p>
            Los cambios se aplican en el siguiente turno. Código está
            desactivado por defecto y se aplica a todos los proyectos del
            daemon.
          </p>
          {data && data.box !== "running" && (
            <p className="notice">
              Para usar los conectores,{" "}
              {data.box === "unavailable"
                ? "comprueba que Docker o Podman esté disponible y actualiza el catálogo."
                : "inicia las cajas de Stratum."}
            </p>
          )}
          <p role="status">{note}</p>
          <div className="connector-grid">
            {data?.connectors.map((c) => {
              const ready = c.needs.every((n) => n.configured);
              const fields = c.oauth
                ? [
                    {
                      name: "client",
                      description:
                        "JSON del cliente OAuth de Google (aplicación de escritorio)",
                      configured: false,
                    },
                    ...c.needs.filter((n) => n.name === "DRIVE_SOURCES"),
                  ]
                : c.needs;
              return (
                <article className="settings-card" key={c.id}>
                  <header className="connector-row">
                    <span className="connector-icon" aria-hidden="true">
                      {icons[c.id] ?? "+"}
                    </span>
                    <h3 className="settings-card__title">{c.name}</h3>
                    <small>
                      {!ready
                        ? "Falta configurar"
                        : c.enabled || c.code
                          ? "Activado"
                          : "Inactivo"}
                    </small>
                  </header>
                  <p>{c.description}</p>
                  <details>
                    <summary>{c.tools.length} herramientas y permisos</summary>
                    <p>{c.hosts.join(", ")}</p>
                    {c.tools.map((t) => (
                      <p key={t.name}>
                        <b>{t.readOnly ? "Lectura" : "Acción"}</b> ·{" "}
                        {t.summary || t.name}
                      </p>
                    ))}
                  </details>
                  <div className="connector-row connector-actions">
                    {(["chat", "code"] as const).map((mode) => {
                      const checked = mode === "chat" ? c.enabled : c.code;
                      const label = mode === "chat" ? "Chat" : "Código";
                      return (
                        <label key={mode}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            aria-label={c.name + " · " + label}
                            onChange={() =>
                              void send({
                                id: c.id,
                                mode,
                                action: checked ? "disable" : "enable",
                              })
                            }
                          />
                          {label}
                        </label>
                      );
                    })}
                    {!!fields.length && (
                      <button
                        className="button"
                        disabled={busy}
                        onClick={() => setEditing(editing === c.id ? "" : c.id)}
                      >
                        {editing === c.id ? "Cancelar" : "Configurar"}
                      </button>
                    )}
                    {c.canCheck && ready && (c.enabled || c.code) && (
                      <button
                        className="button"
                        disabled={busy || data.box !== "running"}
                        onClick={() =>
                          void send(
                            {
                              action: "check",
                              id: c.id,
                              mode: c.enabled ? "chat" : "code",
                            },
                            c.name,
                          )
                        }
                      >
                        Comprobar
                      </button>
                    )}
                  </div>
                  {editing === c.id && (
                    <form
                      autoComplete="off"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const values: Record<string, string> = {};
                        new FormData(e.currentTarget).forEach((value, k) => {
                          if (String(value).trim())
                            values[k] = String(value).trim();
                        });
                        if (!Object.keys(values).length) return;
                        e.currentTarget.reset();
                        void send(
                          { action: "setup", id: c.id, values },
                          c.name,
                        );
                      }}
                    >
                      {c.id === "drive" && (
                        <p>
                          Google concede lectura de toda la cuenta. Usa una
                          cuenta dedicada. Indica las fuentes como
                          alias=fileId,otro=fileId.
                        </p>
                      )}
                      {fields.map((n) => (
                        <label key={n.name}>
                          {n.description}
                          <input
                            {...SECRET_INPUT_PROPS}
                            name={n.name}
                            required={c.oauth || !n.configured}
                            placeholder={
                              n.configured && !c.oauth
                                ? "Vacío conserva el valor actual"
                                : n.name
                            }
                          />
                        </label>
                      ))}
                      <button className="button" disabled={busy}>
                        {c.oauth
                          ? "Autorizar con Google"
                          : "Guardar credenciales"}
                      </button>
                    </form>
                  )}
                </article>
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
}
