//! Lo que sale de este cliente hacia quien lo usa (la app o `dot-probe`).
//!
//! Todo lo de aquí se serializa y **llega al webview**: ningún tipo lleva el
//! token del canal, la ruta del pipe, la del endpoint ni la clave de aprobador.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::approver::ApproverStatus;

/// Estado de la conexión con el daemon. Una máquina de estados, no una
/// colección de booleanos: en cada momento vale exactamente una variante.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum ConnectionState {
    /// Dot acaba de arrancar (o se pidió reintentar) y aún no sabe si hay daemon.
    Starting,
    /// No había daemon y Dot lo está arrancando (`stratum daemon start`).
    DaemonStarting,
    Connecting,
    Connected {
        server_version: String,
        server_platform: String,
        /// `STRATUM_PROTOCOL_REVISION` del daemon; `None` si no la anunció (uno
        /// anterior a que existiera). Solo informa: no decide nada del enlace.
        server_revision: Option<u64>,
        protocol: u64,
        /// Capacidades **concedidas**: pueden ser menos de las pedidas.
        capabilities: Vec<String>,
        features: Vec<String>,
    },
    /// Hubo conexión y se perdió: se reintenta solo, sin arrancar el daemon.
    Reconnecting {
        attempt: u32,
    },
    /// El daemon habla otra versión del protocolo. No se intenta conectar.
    Incompatible {
        client_protocol: u64,
        /// `None` si el daemon no dijo cuál habla.
        daemon_protocol: Option<u64>,
        daemon_version: Option<String>,
    },
    /// No hay conexión y Dot no la está estableciendo. Si aparece un daemon, se
    /// conecta solo; `retry` lo vuelve a intentar desde el principio.
    Error {
        message: String,
        /// Un motivo con tipo, cuando lo hay: la interfaz no deduce nada del texto.
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<ErrorReason>,
    },
}

/// Motivos de `ConnectionState::Error` que la interfaz trata aparte.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorReason {
    /// No había daemon y no se encontró la CLI para arrancarlo (Dot la exige instalada).
    CliMissing,
}

impl ConnectionState {
    /// Un error sin motivo con tipo.
    pub fn error(message: impl Into<String>) -> Self {
        ConnectionState::Error {
            message: message.into(),
            reason: None,
        }
    }

    pub fn is_connected(&self) -> bool {
        matches!(self, ConnectionState::Connected { .. })
    }

    /// Para los logs: el nombre del estado, sin datos.
    pub fn name(&self) -> &'static str {
        match self {
            ConnectionState::Starting => "starting",
            ConnectionState::DaemonStarting => "daemon-starting",
            ConnectionState::Connecting => "connecting",
            ConnectionState::Connected { .. } => "connected",
            ConnectionState::Reconnecting { .. } => "reconnecting",
            ConnectionState::Incompatible { .. } => "incompatible",
            ConnectionState::Error { .. } => "error",
        }
    }
}

/// Canal nativo → interfaz. `snapshot` y `events` llevan DTOs del protocolo sin
/// tocar (ya redactados por el anfitrión de la sesión): quien los recibe los
/// valida contra el contrato antes de usarlos.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum DotEvent {
    Connection {
        state: ConnectionState,
    },
    /// Las sesiones vivas que conoce el daemon. **Sustituye**: una sesión que no
    /// está aquí ya no existe para Dot.
    Sessions {
        session_ids: Vec<String>,
        /// Sesiones vivas que Dot **no** sigue porque ya sigue
        /// [`crate::link::MAX_FOLLOWED_SESSIONS`]: la lista es parcial y la
        /// interfaz lo dice. `0` = se sigue todo lo que hay.
        unfollowed: usize,
    },
    /// Foto de una sesión: sustituye lo que se tuviera de ella.
    Snapshot {
        session_id: String,
        snapshot: Value,
    },
    /// Eventos posteriores a la última foto, en orden y sin repetidos.
    Events {
        session_id: String,
        events: Vec<Value>,
    },
    /// Estado de la autoridad de aprobar (`crate::approver`). Sin datos: ni la
    /// clave ni nada derivado de ella.
    Approver {
        status: ApproverStatus,
    },
    /// M12 — la foto de conjunto **sin interpretar** (estado operativo de todas
    /// las sesiones, sin conversaciones). Sustituye a la anterior. Solo con un
    /// perfil que la reenvía ([`crate::link::ClientProfile::forward_overview`]).
    Overview {
        overview: Value,
    },
    /// M12 — eventos de la suscripción de conjunto, sin interpretar, en orden.
    OverviewEvents {
        events: Vec<Value>,
    },
    /// Desktop: un lote de la traza de la sesión pedida (`LinkHandle::trace`).
    /// Los registros pasan **sin interpretar** (ya redactados por quien los
    /// escribe). Con `reset` sustituye todo lo que se tuviera; sin él, añade.
    TraceRecords {
        session_id: String,
        reset: bool,
        format: u64,
        records: Vec<Value>,
    },
    /// Desktop: la traza pedida no se puede seguir (`code`/`reason` del daemon:
    /// `UNAVAILABLE`/`peer-hosted`, `NOT_FOUND`…; o `INVALID_TRACE`, `TIMEOUT`).
    TraceUnavailable {
        session_id: String,
        code: String,
        reason: Option<String>,
    },
}

/// Órdenes que Dot puede dar sobre un run. No hay más: es la lista blanca.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlAction {
    Pause {
        session_id: String,
        run_id: Option<String>,
    },
    Resume {
        session_id: String,
        run_id: Option<String>,
    },
    Cancel {
        session_id: String,
        run_id: Option<String>,
    },
    Steer {
        session_id: String,
        text: String,
        /// Rutas de imágenes que acompañan al mensaje (1..5; vacío = ninguna).
        images: Vec<String>,
    },
}

impl ControlAction {
    pub fn name(&self) -> &'static str {
        match self {
            ControlAction::Pause { .. } => "pause",
            ControlAction::Resume { .. } => "resume",
            ControlAction::Cancel { .. } => "cancel",
            ControlAction::Steer { .. } => "steer",
        }
    }
}

/// Llamadas cuyo resultado es un DTO del protocolo. Aquí **no se interpreta**:
/// vuelve tal cual a quien llama, que lo valida contra el contrato. Abrir una
/// sesión del daemon, iniciar un run en ella, consultar qué perfiles y modelos
/// se pueden elegir y, para Desktop (M12), leer su historial, contexto y
/// memoria, cerrarla y cambiarle el modelo. Qué puede usar cada cliente lo
/// dice su perfil ([`crate::link::ClientProfile`]): Dot no cierra sesiones.
///
/// Lo que no cabe, a propósito: variables de entorno para la sesión (su
/// entorno es el del daemon) ni un `resume`.
///
/// `ListPending` y `GetSession` son consultas del lado nativo: las usa la
/// confirmación nativa ([`crate::confirm`]) para leer **del daemon** qué se va
/// a resolver. Ningún comando del webview las expone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallAction {
    /// `sessions.open`. Todo opcional: lo que falte lo decide el daemon.
    OpenSession {
        cwd: Option<String>,
        agent: Option<String>,
        provider: Option<String>,
        model: Option<String>,
    },
    /// `runs.start`: un mensaje del usuario es un run nuevo de esa sesión.
    StartRun {
        session_id: String,
        input: String,
        /// Rutas de imágenes que acompañan al mensaje (1..5; vacío = ninguna).
        images: Vec<String>,
        /// Modo plan (`mode: 'plan'`); `false` lo omite. Dot pasa siempre `false`.
        plan: bool,
    },
    /// `agents.list`, con los perfiles de proyecto de ese directorio.
    ListAgents { cwd: Option<String> },
    /// `models.list`.
    ListModels,
    /// M12 — `skills.list`: las skills disponibles para un agente (`agent`, y
    /// `cwd` para las de proyecto). Solo lectura.
    ListSkills {
        agent: Option<String>,
        cwd: Option<String>,
    },
    /// `approvals.list` de una sesión: lo que tiene pendiente, según el daemon.
    ListPending { session_id: String },
    /// `sessions.get`: la foto de una sesión (su directorio, su título).
    GetSession { session_id: String },
    /// M12 — `sessions.history`: una página de la conversación guardada, hacia
    /// atrás desde `before` (un id de mensaje), o la última.
    History {
        session_id: String,
        before: Option<String>,
        limit: Option<u32>,
    },
    /// M12 — `sessions.context`: qué recibe el modelo ahora.
    Context { session_id: String },
    /// M12 — `sessions.memory`: la memoria de sesión.
    Memory { session_id: String },
    /// M12 — `sessions.close`: cerrarla. En el daemon también deja de estar guardada.
    CloseSession { session_id: String },
    /// M12 — `sessions.setModel`: otro modelo (y, si se da, otro provider)
    /// para una sesión parada.
    SetModel {
        session_id: String,
        model: String,
        provider: Option<String>,
    },
    /// M14 — `box.status`: el estado de la caja del asistente. Solo lectura.
    BoxStatus,
    /// M14 — `box.start`: arrancarla. La primera vez construye su imagen: tarda.
    BoxStart,
    /// M14 — `box.stop`: pararla. Su home se conserva.
    BoxStop,
    /// M15 — `box.screen`: la pantalla de la caja ahora. Solo lectura.
    BoxScreen,
    /// `images.get`: un trozo de una imagen que el asistente compartió. Solo
    /// lectura. El lado nativo valida el id y el desplazamiento antes de salir.
    ImagesGet {
        image_id: String,
        offset: Option<u64>,
    },
    /// M16 — `routines.list`. Solo lectura.
    RoutinesList,
    /// M16 — `routines.add`. Campos uno a uno: no hay un objeto libre.
    RoutinesAdd {
        name: String,
        schedule: String,
        prompt: String,
        model: Option<String>,
        enabled: Option<bool>,
        limits: Option<RoutineLimits>,
    },
    /// M16 — `routines.update`: solo lo que cambia (`RoutinePatch`).
    RoutinesUpdate {
        routine_id: String,
        patch: RoutinePatch,
    },
    /// M16 — `routines.remove`: borra la rutina y su sesión.
    RoutinesRemove { routine_id: String },
    /// M16 — `routines.run`: dispararla ya, también deshabilitada.
    RoutinesRun { routine_id: String },
    /// M17 — `grants.revoke`: quitar una concesión vigente de una sesión.
    GrantsRevoke {
        session_id: String,
        grant_id: String,
    },
    /// M17 — `memory.decisions` del asistente: las últimas, o la búsqueda si hay
    /// consulta. El nativo fija el agente (`companion`); la consulta no se registra.
    MemoryDecisions { query: Option<String> },
    /// M17 — `memory.forget` del asistente: borrar una decisión por su id.
    MemoryForget { decision_id: String },
    /// M19 — `memory.reclassify` del asistente: mover una decisión a otra sección
    /// (`profile`, `person`, `project`, `topic` o `area`). El nativo fija el agente.
    MemoryReclassify {
        decision_id: String,
        section: String,
    },
    /// M19 — `memory.proposals` del asistente: las propuestas de dreaming pendientes. Solo lectura.
    MemoryProposals,
    /// M19 — `memory.dream` del asistente: una pasada que **propone** (no escribe la memoria).
    /// Gasta modelo: sin respuesta, su resultado es desconocido y no se repite.
    MemoryDream { force: bool },
    /// M19 — `memory.applyProposal`: aplicar una propuesta (lo único que cambia la memoria).
    MemoryApplyProposal { proposal_id: String },
    /// M19 — `memory.rejectProposal`: rechazar una propuesta.
    MemoryRejectProposal { proposal_id: String },
    /// `memory.changes` del asistente: lo que el agente corrigió o retiró de su memoria.
    /// Solo lectura.
    MemoryChanges,
    /// `memory.undoChange`: deshacer uno de esos cambios. Sin respuesta, su resultado es
    /// desconocido y no se repite.
    MemoryUndoChange { change_id: String },
    /// Cierre de M14 — conversación nueva del asistente: `sessions.open` con
    /// `agent: 'companion'` y `fresh: true`, fijados aquí. El daemon compacta y
    /// archiva la actual; el webview no elige agente ni puede cerrar otra sesión.
    NewCompanionConversation,
    /// M18 — `channels.status`: el canal de Telegram (sin token ni código). Solo lectura.
    ChannelsStatus,
    /// M18 — `channels.pairBegin`: un código de un solo uso y su enlace. No da
    /// autoridad por sí solo: el candidato se confirma por la conexión de aprobador.
    ChannelsPairBegin,
    /// M18 — `channels.unpair`: quitar un chat emparejado (solo resta).
    ChannelsUnpair { user_id: i64 },
    /// M20 — `connectors.list`: el catálogo de conectores con su estado y el de
    /// la caja de conectores. Solo lectura.
    ConnectorsList,
    /// M20 — `connectors.disable`: desactivar un conector (solo resta).
    ConnectorsDisable { connector_id: String },
    /// M21 — `reminders.list`: los recordatorios pendientes y los terminados de
    /// los últimos 7 días, por `dueAt`, y si el almacén está en solo lectura.
    RemindersList,
    /// M21 — `reminders.cancel`: cancelar un recordatorio pendiente (solo resta).
    RemindersCancel { reminder_id: String },
    /// M23 — `doctor.run`: el informe de diagnóstico del daemon. Solo lectura, sin
    /// parámetros; puede tardar unos segundos (prueba el provider y el runtime).
    DoctorRun,
    /// M22 — `watches.list`: los vigilantes, las comprobaciones del catálogo y si
    /// el almacén está en solo lectura. Solo lectura.
    WatchesList,
    /// M22 — `watches.pause`: pausar un vigilante activo.
    WatchesPause { watch_id: String },
    /// M22 — `watches.resume`: reanudar un vigilante pausado.
    WatchesResume { watch_id: String },
    /// M22 — `watches.remove`: quitar un vigilante.
    WatchesRemove { watch_id: String },
    /// Desktop (modo código) — `sessions.setAgent`: el perfil de agente de código
    /// de una sesión parada; `None` lo quita (`agent: null`).
    SetAgent {
        session_id: String,
        agent: Option<String>,
    },
    /// Desktop (modo código) — `sessions.setReadOnly` de una sesión parada.
    SetReadOnly { session_id: String, read_only: bool },
    /// Desktop (modo código) — `jobs.cancel`: parar un job en segundo plano.
    CancelJob { session_id: String, job_id: String },
    /// Desktop (modo código) — `git.changes`: el working tree del proyecto de la
    /// sesión. Solo lectura.
    GitChanges { session_id: String },
    /// Desktop (modo código) — `git.diff` de un fichero de `git.changes` (ruta
    /// relativa a la raíz del repo; la confina el daemon). Solo lectura.
    GitDiff { session_id: String, path: String },
    /// Desktop (modo código) — `browser.screen`: el navegador del agente de la
    /// sesión, su estado y la pestaña en JPEG. Solo lectura; nunca lo arranca.
    BrowserScreen { session_id: String },
    /// Desktop (modo código) — `browser.navigate`: la persona mueve ese
    /// navegador (`goto`, `back`, `forward`, `reload`; `url` solo con `goto`).
    BrowserNavigate {
        session_id: String,
        action: String,
        url: Option<String>,
    },
    /// Desktop (modo código) — `sessions.setProfile`: el perfil de sesión de una
    /// sesión parada. El nombre lo valida el daemon contra su config.
    SetSessionProfile { session_id: String, profile: String },
    /// Desktop (modo código) — `sessions.inspect`: cómo está montada la sesión.
    /// Solo lectura; nunca la monta.
    InspectSession { session_id: String },
    /// PL5.5. Solo acciones declarativas de plugins ya cargados por el daemon.
    SessionExtensions {
        session_id: String,
        action: ExtensionAction,
    },
    /// Desktop (modo código) — `sessions.ask`: pregunta lateral sobre la
    /// conversación. La pregunta no se registra.
    AskSession {
        session_id: String,
        question: String,
    },
    /// Desktop (modo código) — `sessions.turns`: los turnos deshacibles. Solo lectura.
    SessionTurns { session_id: String },
    /// Desktop (modo código) — `sessions.init`: crear o actualizar `STRATUM.md`.
    /// El prompt lo pone el daemon; de aquí solo sale el foco.
    InitSession {
        session_id: String,
        focus: Option<String>,
    },
    /// Desktop (modo código) — `sessions.reloadMcp`: relanzar sus servers MCP.
    ReloadMcp { session_id: String },
    /// Desktop (modo código) — `jobs.background`: el comando en primer plano pasa a job.
    BackgroundJobs { session_id: String },
    /// Desktop (modo código) — `memory.decisions` del **proyecto de esa sesión**:
    /// la memoria la fija la sesión (el daemon resuelve su directorio), no una
    /// ruta que elija el webview. La consulta no se registra.
    ProjectMemoryDecisions {
        session_id: String,
        query: Option<String>,
    },
    /// Desktop (modo código) — `memory.forget` en la memoria del proyecto de esa sesión.
    ProjectMemoryForget {
        session_id: String,
        decision_id: String,
    },
    /// Desktop (modo código) — `memory.documents`: los `STRATUM.md` de esa sesión.
    ProjectMemoryDocuments { session_id: String },
    /// M25 fase 4 — `voice.begin`: abrir la subida de una nota. La sesión solo
    /// dice en qué traza se anota. Devuelve el `uploadId` **sin interpretar**,
    /// que el lado nativo usa para los otros tres.
    VoiceBegin { session_id: String },
    /// M25 fase 4 — `voice.append`: un trozo de PCM16 LE mono a 16 kHz, con `seq`
    /// desde 0. Los bytes viajan en base64; se validan antes de salir.
    VoiceAppend {
        upload_id: String,
        seq: u64,
        /// PCM16 little-endian, mono a 16 kHz: par y ≤ 64 KiB (`dot-link` lo mira).
        pcm: Vec<u8>,
    },
    /// M25 fase 4 — `voice.end`: cerrar la subida, que el daemon transcriba.
    VoiceEnd { upload_id: String },
    /// M25 fase 4 — `voice.cancel`: tirar el audio, sin transcribir.
    VoiceCancel { upload_id: String },
}

/// M16 — topes de una rutina (`ProtocolRoutineLimits`). Se validan en
/// [`crate::link`] antes de salir; el daemon vuelve a comprobarlos.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutineLimits {
    pub max_iterations: Option<u32>,
    pub timeout_minutes: Option<u32>,
}

/// M16 — qué cambia `routines.update`. Todo opcional; lo que no se nombra no
/// se toca. `clear_model` / `clear_limits` expresan el `null` del contrato
/// (quitar el valor) sin depender de la diferencia entre «ausente» y `null`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutinePatch {
    pub name: Option<String>,
    pub schedule: Option<String>,
    pub prompt: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub clear_model: bool,
    pub enabled: Option<bool>,
    pub limits: Option<RoutineLimits>,
    #[serde(default)]
    pub clear_limits: bool,
}

/// Diálogos del plugin. No contiene rutas de carga, métodos IPC ni decisiones de aprobación.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ExtensionAction {
    Catalog {},
    Panel {
        id: String,
    },
    Start {
        name: String,
        args: String,
    },
    Poll {
        token: String,
    },
    Answer {
        token: String,
        step: u32,
        values: Vec<String>,
    },
    Cancel {
        token: String,
    },
}

impl CallAction {
    pub fn name(&self) -> &'static str {
        match self {
            CallAction::OpenSession { .. } => "open-session",
            CallAction::StartRun { .. } => "start-run",
            CallAction::ListAgents { .. } => "list-agents",
            CallAction::ListModels => "list-models",
            CallAction::ListSkills { .. } => "list-skills",
            CallAction::ListPending { .. } => "list-pending",
            CallAction::GetSession { .. } => "get-session",
            CallAction::History { .. } => "history",
            CallAction::Context { .. } => "context",
            CallAction::Memory { .. } => "memory",
            CallAction::CloseSession { .. } => "close-session",
            CallAction::SetModel { .. } => "set-model",
            CallAction::BoxStatus => "box-status",
            CallAction::BoxStart => "box-start",
            CallAction::BoxStop => "box-stop",
            CallAction::BoxScreen => "box-screen",
            CallAction::ImagesGet { .. } => "images-get",
            CallAction::RoutinesList => "routines-list",
            CallAction::RoutinesAdd { .. } => "routines-add",
            CallAction::RoutinesUpdate { .. } => "routines-update",
            CallAction::RoutinesRemove { .. } => "routines-remove",
            CallAction::RoutinesRun { .. } => "routines-run",
            CallAction::GrantsRevoke { .. } => "grants-revoke",
            CallAction::MemoryDecisions { .. } => "memory-decisions",
            CallAction::MemoryForget { .. } => "memory-forget",
            CallAction::MemoryReclassify { .. } => "memory-reclassify",
            CallAction::MemoryProposals => "memory-proposals",
            CallAction::MemoryDream { .. } => "memory-dream",
            CallAction::MemoryApplyProposal { .. } => "memory-apply-proposal",
            CallAction::MemoryRejectProposal { .. } => "memory-reject-proposal",
            CallAction::MemoryChanges => "memory-changes",
            CallAction::MemoryUndoChange { .. } => "memory-undo-change",
            CallAction::NewCompanionConversation => "new-companion-conversation",
            CallAction::ChannelsStatus => "channels-status",
            CallAction::ChannelsPairBegin => "channels-pair-begin",
            CallAction::ChannelsUnpair { .. } => "channels-unpair",
            CallAction::ConnectorsList => "connectors-list",
            CallAction::ConnectorsDisable { .. } => "connectors-disable",
            CallAction::RemindersList => "reminders-list",
            CallAction::RemindersCancel { .. } => "reminders-cancel",
            CallAction::DoctorRun => "doctor-run",
            CallAction::WatchesList => "watches-list",
            CallAction::WatchesPause { .. } => "watches-pause",
            CallAction::WatchesResume { .. } => "watches-resume",
            CallAction::WatchesRemove { .. } => "watches-remove",
            CallAction::SetAgent { .. } => "set-agent",
            CallAction::SetReadOnly { .. } => "set-read-only",
            CallAction::CancelJob { .. } => "cancel-job",
            CallAction::GitChanges { .. } => "git-changes",
            CallAction::GitDiff { .. } => "git-diff",
            CallAction::BrowserScreen { .. } => "browser-screen",
            CallAction::BrowserNavigate { .. } => "browser-navigate",
            CallAction::SetSessionProfile { .. } => "set-session-profile",
            CallAction::InspectSession { .. } => "inspect-session",
            CallAction::SessionExtensions { .. } => "session-extensions",
            CallAction::AskSession { .. } => "ask-session",
            CallAction::SessionTurns { .. } => "session-turns",
            CallAction::InitSession { .. } => "init-session",
            CallAction::ReloadMcp { .. } => "reload-mcp",
            CallAction::BackgroundJobs { .. } => "background-jobs",
            CallAction::ProjectMemoryDecisions { .. } => "project-memory-decisions",
            CallAction::ProjectMemoryForget { .. } => "project-memory-forget",
            CallAction::ProjectMemoryDocuments { .. } => "project-memory-documents",
            CallAction::VoiceBegin { .. } => "voice-begin",
            CallAction::VoiceAppend { .. } => "voice-append",
            CallAction::VoiceEnd { .. } => "voice-end",
            CallAction::VoiceCancel { .. } => "voice-cancel",
        }
    }

    /// Cambia algo: sin respuesta, su resultado es desconocido y no se repite.
    pub fn mutating(&self) -> bool {
        matches!(
            self,
            CallAction::OpenSession { .. }
                | CallAction::StartRun { .. }
                | CallAction::CloseSession { .. }
                | CallAction::SetModel { .. }
                | CallAction::BoxStart
                | CallAction::BoxStop
                | CallAction::RoutinesAdd { .. }
                | CallAction::RoutinesUpdate { .. }
                | CallAction::RoutinesRemove { .. }
                | CallAction::RoutinesRun { .. }
                | CallAction::GrantsRevoke { .. }
                | CallAction::MemoryForget { .. }
                | CallAction::MemoryReclassify { .. }
                | CallAction::MemoryDream { .. }
                | CallAction::MemoryApplyProposal { .. }
                | CallAction::MemoryRejectProposal { .. }
                | CallAction::MemoryUndoChange { .. }
                | CallAction::NewCompanionConversation
                | CallAction::ChannelsPairBegin
                | CallAction::ChannelsUnpair { .. }
                | CallAction::ConnectorsDisable { .. }
                | CallAction::RemindersCancel { .. }
                | CallAction::WatchesPause { .. }
                | CallAction::WatchesResume { .. }
                | CallAction::WatchesRemove { .. }
                | CallAction::SessionExtensions { .. }
                | CallAction::SetAgent { .. }
                | CallAction::SetReadOnly { .. }
                | CallAction::CancelJob { .. }
                | CallAction::BrowserNavigate { .. }
                | CallAction::SetSessionProfile { .. }
                | CallAction::AskSession { .. }
                | CallAction::InitSession { .. }
                | CallAction::ReloadMcp { .. }
                | CallAction::BackgroundJobs { .. }
                | CallAction::ProjectMemoryForget { .. }
                // M25 fase 4: los cuatro de la voz cambian algo en el daemon (una
                // subida abierta, llena, cerrada o tirada): sin respuesta, su
                // resultado es desconocido y no se repiten.
                | CallAction::VoiceBegin { .. }
                | CallAction::VoiceAppend { .. }
                | CallAction::VoiceEnd { .. }
                | CallAction::VoiceCancel { .. }
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommandErrorKind {
    /// Los argumentos no valen. No se envió nada.
    Invalid,
    /// No salió: sin conexión, o sin la capacidad `control`. Repetir es seguro.
    NotSent,
    /// Salió y no hubo respuesta (conexión caída o plazo vencido): **no se sabe**
    /// si se aplicó. No se reenvía: el estado dirá qué pasó.
    Unknown,
    /// Una **consulta** salió y no hubo respuesta. No cambió nada: repetir es seguro.
    NoAnswer,
    /// El daemon (o el anfitrión de la sesión) contestó con un error.
    Rejected,
    /// Una resolución sensible que la persona **no confirmó** en la ventana
    /// nativa (la canceló, caducó, o la solicitud o la autoridad cambiaron
    /// mientras tanto). No se envió nada. `reason` dice cuál
    /// ([`crate::confirm::CancelReason`]).
    NotConfirmed,
}

/// Por qué no se pudo dar una orden.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub kind: CommandErrorKind,
    /// Código del protocolo (`UNAVAILABLE`, `STALE_STATE`…), solo con `rejected`.
    pub code: Option<String>,
    /// `data.reason` del error (`host-unavailable`, `peer-hosted`).
    pub reason: Option<String>,
    pub message: String,
}

impl CommandError {
    pub fn new(kind: CommandErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            code: None,
            reason: None,
            message: message.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn el_estado_se_serializa_con_kind() {
        assert_eq!(
            serde_json::to_value(ConnectionState::DaemonStarting).unwrap(),
            json!({ "kind": "daemon-starting" })
        );
        assert_eq!(
            serde_json::to_value(ConnectionState::Reconnecting { attempt: 2 }).unwrap(),
            json!({ "kind": "reconnecting", "attempt": 2 })
        );
        assert_eq!(
            serde_json::to_value(ConnectionState::Incompatible {
                client_protocol: 1,
                daemon_protocol: Some(2),
                daemon_version: Some("1.0.0".into())
            })
            .unwrap(),
            json!({ "kind": "incompatible", "clientProtocol": 1, "daemonProtocol": 2, "daemonVersion": "1.0.0" })
        );
    }

    #[test]
    fn la_revision_del_daemon_se_serializa_y_falta_como_null() {
        let connected = |server_revision| ConnectionState::Connected {
            server_version: "0.15.0".into(),
            server_platform: "win32".into(),
            server_revision,
            protocol: 1,
            capabilities: vec![],
            features: vec![],
        };
        let v = serde_json::to_value(connected(Some(1))).unwrap();
        assert_eq!(v["serverRevision"], json!(1));
        let v = serde_json::to_value(connected(None)).unwrap();
        assert!(v["serverRevision"].is_null());
        assert!(v.as_object().unwrap().contains_key("serverRevision"));
    }

    #[test]
    fn los_eventos_se_serializan_con_type() {
        assert_eq!(
            serde_json::to_value(DotEvent::Sessions {
                session_ids: vec!["a".into()],
                unfollowed: 0,
            })
            .unwrap(),
            json!({ "type": "sessions", "sessionIds": ["a"], "unfollowed": 0 })
        );
        assert_eq!(
            serde_json::to_value(DotEvent::Snapshot {
                session_id: "a".into(),
                snapshot: json!({ "seq": 1 })
            })
            .unwrap(),
            json!({ "type": "snapshot", "sessionId": "a", "snapshot": { "seq": 1 } })
        );
    }

    #[test]
    fn la_traza_se_serializa_con_su_sobre() {
        assert_eq!(
            serde_json::to_value(DotEvent::TraceRecords {
                session_id: "a".into(),
                reset: true,
                format: 1,
                records: vec![json!({ "t": "turn", "at": 1, "input": "hola" })],
            })
            .unwrap(),
            json!({
                "type": "trace-records", "sessionId": "a", "reset": true, "format": 1,
                "records": [{ "t": "turn", "at": 1, "input": "hola" }]
            })
        );
        assert_eq!(
            serde_json::to_value(DotEvent::TraceUnavailable {
                session_id: "a".into(),
                code: "UNAVAILABLE".into(),
                reason: Some("peer-hosted".into()),
            })
            .unwrap(),
            json!({
                "type": "trace-unavailable", "sessionId": "a",
                "code": "UNAVAILABLE", "reason": "peer-hosted"
            })
        );
    }

    #[test]
    fn solo_abrir_e_iniciar_cambian_algo() {
        let open = CallAction::OpenSession {
            cwd: None,
            agent: None,
            provider: None,
            model: None,
        };
        let start = CallAction::StartRun {
            session_id: "s".into(),
            input: "hola".into(),
            images: Vec::new(),
            plan: false,
        };
        assert!(open.mutating() && start.mutating());
        assert!(!CallAction::ListModels.mutating());
        assert!(!CallAction::ListSkills {
            agent: None,
            cwd: None
        }
        .mutating());
        assert!(!CallAction::ListAgents { cwd: None }.mutating());
        assert!(!CallAction::ListPending {
            session_id: "s".into()
        }
        .mutating());
        assert!(!CallAction::GetSession {
            session_id: "s".into()
        }
        .mutating());
        assert_eq!(
            serde_json::to_value(CommandErrorKind::NotConfirmed).unwrap(),
            json!("not-confirmed")
        );
        assert_eq!(
            serde_json::to_value(CommandErrorKind::NoAnswer).unwrap(),
            json!("no-answer")
        );
    }

    #[test]
    fn el_error_de_una_orden() {
        let err = CommandError::new(CommandErrorKind::NotSent, "x");
        assert_eq!(
            serde_json::to_value(err).unwrap(),
            json!({ "kind": "not-sent", "code": null, "reason": null, "message": "x" })
        );
    }
}
