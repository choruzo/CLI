//! El enlace con el daemon: un actor que descubre, conecta, hace el handshake,
//! mantiene las suscripciones y reconecta. Es **el** ciclo de vida de la
//! conexión de Dot; la interfaz solo ve su [`ConnectionState`] y sus [`DotEvent`].
//!
//! ```text
//! starting ──► connecting ──► connected ──► reconnecting ──► connected
//!    │             ▲                              (el daemon volvió)
//!    ▼             │
//! daemon-starting ─┘        incompatible · error  (se sale con `retry`, o
//!                                                  solo si aparece otro daemon)
//! ```
//!
//! Reglas que no se rompen:
//!
//!  - **Dot es un cliente.** Pide el rol `operator` (`observe` + `control`) y
//!    nunca `approver`. Los métodos que puede enviar son los de [`MainMethod`]; la autoridad de
//!    aprobar va por otra conexión ([`crate::approver`]).
//!  - **Cerrar Dot no toca nada.** Al terminar solo se cierra el socket: no hay
//!    `core.shutdown`, ni cancelaciones, ni cierre de sesiones.
//!  - **La foto es la autoridad.** Toda suscripción de sesión se abre pidiendo
//!    foto, también al reconectar; un hueco de `seq` pide otra.
//!  - **Reconectar no es reintentar.** Una orden enviada y sin respuesta queda
//!    con resultado desconocido; no se reenvía.
//!  - **El daemon se arranca una vez por intento explícito** (al abrir Dot o al
//!    pulsar reintentar), nunca al reconectar: si alguien lo paró, no se le
//!    lleva la contraria.
//!  - **Antes del token, quién escucha.** El sistema dice qué proceso atiende el
//!    canal ([`crate::peer`]); si no es el que publicó el endpoint (u otro
//!    usuario), no se envía nada.
//!  - **Colas acotadas.** Las órdenes con respuesta van por una cola de
//!    [`MAX_QUEUED_COMMANDS`] y, llena, se rechazan (`not-sent`) en vez de
//!    crecer; las que no pueden perderse (cerrar, reintentar, `attach`, foco)
//!    no ocupan cola: se anotan y se coalescen.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::collections::VecDeque;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt, WriteHalf};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::time::Instant;

use crate::discovery::{self, Discovery, Endpoint};
use crate::framing::LineDecoder;
use crate::launcher::{DaemonLauncher, LaunchError};
use crate::log::Logger;
use crate::peer::{self, PeerCheck};
use crate::state::{
    CallAction, CommandError, CommandErrorKind, ConnectionState, ControlAction, DotEvent,
    ErrorReason, RoutineLimits,
};
use crate::subscriptions::{Membership, OverviewSub, SessionSub};
use crate::transport::{self, Stream};
use crate::wire::{self, Incoming, MainMethod, WireError};
use crate::{
    MAX_ID_CHARS, MAX_INPUT_CHARS, MAX_MESSAGE_BYTES, MAX_NAME_CHARS, MAX_PATH_CHARS,
    PROTOCOL_VERSION,
};

/// Sesiones que Dot sigue a la vez. Por encima, las más recientes de la foto
/// de conjunto se quedan sin seguir (y se registra).
pub const MAX_FOLLOWED_SESSIONS: usize = 64;

/// De las sesiones que no se siguen, cuántas se recuerdan (para contarlas y
/// seguirlas cuando quede hueco). Por encima, la cuenta se queda corta.
pub const MAX_UNFOLLOWED_TRACKED: usize = 4_096;

/// Órdenes con respuesta esperando al actor. Llena, la siguiente no se encola.
pub const MAX_QUEUED_COMMANDS: usize = 64;

/// Órdenes y llamadas enviadas al daemon y aún sin respuesta, a la vez.
pub const MAX_IN_FLIGHT: usize = 32;

/// Mensajes por página de `sessions.history` (`HISTORY_LIMITS.messages`).
pub const MAX_HISTORY_PAGE: u32 = 100;

#[derive(Debug, Clone)]
pub struct Timings {
    pub backoff_initial: Duration,
    pub backoff_max: Duration,
    pub request_timeout: Duration,
    /// Abrir una sesión arranca sus servers MCP: puede tardar mucho más que una orden.
    pub open_timeout: Duration,
    /// M14 — arrancar la caja: la primera vez construye su imagen (minutos).
    pub box_timeout: Duration,
    /// Cierre de M14 — conversación nueva del asistente: compactar la actual
    /// llama al modelo de memoria, una o varias veces.
    pub fresh_timeout: Duration,
    /// M19 — una pasada de dreaming llama al modelo (hasta 2 minutos) y no es una orden corta.
    pub dream_timeout: Duration,
    /// M23 — `doctor.run` prueba el provider (hasta 3 s) y el runtime de contenedores.
    pub doctor_timeout: Duration,
    /// M25 fase 4 — `voice.end`: la primera nota arranca el worker y carga el
    /// modelo (~13 s medidos) y comparte cola con las notas de Telegram.
    pub voice_timeout: Duration,
    /// Modo código — la pregunta lateral llama al modelo (el daemon la corta a los 2 minutos).
    pub ask_timeout: Duration,
    pub handshake_timeout: Duration,
    /// Cuánto se espera a que el daemon recién arrancado atienda.
    pub daemon_start_wait: Duration,
    /// Cada cuánto se relee el endpoint sin conexión (`error`, `incompatible`).
    pub idle_poll: Duration,
    pub connect_wait: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self {
            backoff_initial: Duration::from_millis(250),
            backoff_max: Duration::from_secs(5),
            request_timeout: Duration::from_secs(10),
            open_timeout: Duration::from_secs(90),
            box_timeout: Duration::from_secs(20 * 60),
            fresh_timeout: Duration::from_secs(10 * 60),
            dream_timeout: Duration::from_secs(5 * 60),
            doctor_timeout: Duration::from_secs(30),
            voice_timeout: Duration::from_secs(120),
            ask_timeout: Duration::from_secs(150),
            handshake_timeout: Duration::from_secs(5),
            daemon_start_wait: Duration::from_secs(10),
            idle_poll: Duration::from_secs(2),
            connect_wait: Duration::from_secs(2),
        }
    }
}

/// Qué sesiones sigue el enlace con una suscripción propia (con su foto).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FollowPolicy {
    /// Todas las vivas (hasta [`MAX_FOLLOWED_SESSIONS`]): Dot pinta su
    /// actividad en la lista.
    All,
    /// Solo la enfocada (M12, Desktop): la lista sale de la foto de conjunto,
    /// que ya trae el estado operativo de cada sesión, y la conversación
    /// solo se pide de la que se está mirando.
    Focused,
}

/// Quién es este cliente para el daemon y qué puede pedirle. Es un perfil
/// cerrado: solo existen [`ClientProfile::DOT`] y [`ClientProfile::DESKTOP`].
/// No da autoridad: lo que se puede hacer lo decide el daemon por las
/// capacidades que concede; el perfil solo **resta** (lo que no está en
/// `methods` no sale de aquí aunque el daemon lo permitiera).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientProfile {
    kind: &'static str,
    name: &'static str,
    follow: FollowPolicy,
    forward_overview: bool,
    methods: &'static [MainMethod],
    /// De qué agente embebido es la memoria que ve este cliente (`memory.*`):
    /// la fija el perfil, no el shell ni el webview. Dot ve la del `companion`
    /// y Desktop la del `assistant`; ninguno la del otro.
    memory_agent: &'static str,
}

const DOT_METHODS: &[MainMethod] = &[
    MainMethod::CoreHello,
    MainMethod::EventsSubscribe,
    MainMethod::EventsUnsubscribe,
    MainMethod::RunsPause,
    MainMethod::RunsResume,
    MainMethod::RunsCancel,
    MainMethod::RunsSteer,
    MainMethod::RunsStart,
    MainMethod::SessionsOpen,
    MainMethod::AgentsList,
    MainMethod::ModelsList,
    MainMethod::ApprovalsList,
    MainMethod::SessionsGet,
    // M14: la caja del asistente (sin `box.reset`, que no está en `MainMethod`).
    MainMethod::BoxStatus,
    MainMethod::BoxStart,
    MainMethod::BoxStop,
    // M15: su pantalla, en solo lectura.
    MainMethod::BoxScreen,
    // Las imágenes que comparte el asistente, por trozos y en solo lectura.
    MainMethod::ImagesGet,
    // M16: sus rutinas (Desktop no las tiene: son del asistente de Dot).
    MainMethod::RoutinesList,
    MainMethod::RoutinesAdd,
    MainMethod::RoutinesUpdate,
    MainMethod::RoutinesRemove,
    MainMethod::RoutinesRun,
    // M17: revocar una concesión (solo resta autoridad).
    MainMethod::GrantsRevoke,
    // M17: inspector de memoria del companion (la del perfil, `memory_agent`).
    MainMethod::MemoryDecisions,
    MainMethod::MemoryForget,
    MainMethod::MemoryReclassify,
    MainMethod::MemoryProposals,
    MainMethod::MemoryDream,
    MainMethod::MemoryApplyProposal,
    MainMethod::MemoryRejectProposal,
    MainMethod::MemoryChanges,
    MainMethod::MemoryUndoChange,
    MainMethod::SessionsMemory,
    // M18: el canal de Telegram (emparejar de verdad va por el broker de aprobador).
    MainMethod::ChannelsStatus,
    MainMethod::ChannelsPairBegin,
    MainMethod::ChannelsUnpair,
    // M20: los conectores del asistente (activar va por el broker de aprobador).
    MainMethod::ConnectorsList,
    MainMethod::ConnectorsDisable,
    // M21: los recordatorios del asistente (cancelar solo resta; crearlos no es de un cliente).
    MainMethod::RemindersList,
    MainMethod::RemindersCancel,
    // M23: el diagnóstico del daemon (solo lectura).
    MainMethod::DoctorRun,
    // M22: los vigilantes del asistente (pausar, reanudar y quitar; `watches.add` exige `approve`: no va).
    MainMethod::WatchesList,
    MainMethod::WatchesPause,
    MainMethod::WatchesResume,
    MainMethod::WatchesRemove,
    // M25 fase 4: la voz (el audio lo graba Dot; Desktop no la tiene).
    MainMethod::VoiceBegin,
    MainMethod::VoiceAppend,
    MainMethod::VoiceEnd,
    MainMethod::VoiceCancel,
];

const DESKTOP_METHODS: &[MainMethod] = &[
    MainMethod::CoreHello,
    MainMethod::EventsSubscribe,
    MainMethod::EventsUnsubscribe,
    MainMethod::RunsPause,
    MainMethod::RunsResume,
    MainMethod::RunsCancel,
    MainMethod::RunsSteer,
    MainMethod::RunsStart,
    MainMethod::SessionsOpen,
    MainMethod::AgentsList,
    MainMethod::ModelsList,
    MainMethod::ApprovalsList,
    MainMethod::SessionsGet,
    MainMethod::SessionsHistory,
    MainMethod::SessionsContext,
    MainMethod::SessionsMemory,
    MainMethod::SessionsClose,
    MainMethod::SessionsSetModel,
    MainMethod::SkillsList,
    // Panel de memoria global: la del asistente (`memory_agent`).
    MainMethod::MemoryDecisions,
    MainMethod::MemoryForget,
    MainMethod::MemoryReclassify,
    MainMethod::MemoryProposals,
    MainMethod::MemoryDream,
    MainMethod::MemoryApplyProposal,
    MainMethod::MemoryRejectProposal,
    MainMethod::MemoryChanges,
    MainMethod::MemoryUndoChange,
    // Panel de trayectoria: la traza de la sesión que se mira (solo lectura).
    MainMethod::TraceSubscribe,
    MainMethod::TraceUnsubscribe,
    // Modo código: conducir una sesión del agente de código en un proyecto
    // (perfil, solo lectura, jobs) y ver sus cambios. Deshacer turnos no está
    // aquí: exige `approve` y va por el broker de aprobador.
    MainMethod::SessionsSetAgent,
    MainMethod::SessionsSetReadOnly,
    MainMethod::JobsCancel,
    MainMethod::GitChanges,
    MainMethod::GitDiff,
    // M17: revocar una concesión abierta al aprobar (solo resta autoridad).
    MainMethod::GrantsRevoke,
    // El navegador del agente de la sesión: mirarlo y moverlo (sin aprobar orígenes).
    MainMethod::BrowserScreen,
    MainMethod::BrowserNavigate,
    // Modo código: el perfil de sesión y cómo está montada (lo que `chat` da con
    // `/profile`, `/tools`, `/env` y `/plugins`).
    MainMethod::SessionsSetProfile,
    MainMethod::SessionsInspect,
    MainMethod::SessionsExtensions,
    // Modo código: pregunta lateral (`/btw`), turnos deshacibles (`/rewind`),
    // pasar a segundo plano (Ctrl+B) y los `STRATUM.md` del proyecto.
    MainMethod::SessionsAsk,
    MainMethod::SessionsTurns,
    MainMethod::JobsBackground,
    MainMethod::MemoryDocuments,
    // Modo código: `/init` y `/mcp reload`.
    MainMethod::SessionsInit,
    MainMethod::SessionsReloadMcp,
];

impl ClientProfile {
    /// Stratum Dot: sigue todas las sesiones; de una sesión, abrirla e iniciar
    /// sus runs, pero no cerrarla ni reconfigurarla.
    pub const DOT: ClientProfile = ClientProfile {
        kind: "dot",
        name: "stratum-dot",
        follow: FollowPolicy::All,
        forward_overview: false,
        methods: DOT_METHODS,
        memory_agent: "companion",
    };

    /// Stratum Desktop (M12): lista por la foto de conjunto, conversación solo
    /// de la sesión abierta, y lo de M11 (historial, contexto, memoria),
    /// cerrar y cambiar el modelo.
    pub const DESKTOP: ClientProfile = ClientProfile {
        kind: "desktop",
        name: "stratum-desktop",
        follow: FollowPolicy::Focused,
        forward_overview: true,
        methods: DESKTOP_METHODS,
        memory_agent: "assistant",
    };

    pub fn kind(&self) -> &'static str {
        self.kind
    }

    pub fn name(&self) -> &'static str {
        self.name
    }

    pub fn follow(&self) -> FollowPolicy {
        self.follow
    }

    pub fn forward_overview(&self) -> bool {
        self.forward_overview
    }

    pub fn methods(&self) -> &'static [MainMethod] {
        self.methods
    }

    pub fn allows(&self, method: MainMethod) -> bool {
        self.methods.contains(&method)
    }

    pub fn memory_agent(&self) -> &'static str {
        self.memory_agent
    }
}

pub struct LinkConfig {
    /// Carpeta de `endpoint.json` (`~/.stratum/daemon/`).
    pub endpoint_dir: PathBuf,
    /// Qué cliente es (M12): Dot o Desktop.
    pub profile: ClientProfile,
    /// Versión del cliente, para `core.hello`.
    pub client_version: String,
    /// Arrancar el daemon si no hay ninguno al abrir Dot (o al reintentar).
    pub autostart: bool,
    pub launcher: Arc<dyn DaemonLauncher>,
    pub logger: Logger,
    pub timings: Timings,
}

type ControlReply = oneshot::Sender<Result<String, CommandError>>;
type CallReply = oneshot::Sender<Result<Value, CommandError>>;

enum Cmd {
    Attach,
    Retry,
    Focus(Option<String>),
    Resync(String),
    /// Desktop: de qué sesión se sigue la traza (`None`: de ninguna).
    Trace(Option<String>),
    Control(ControlAction, ControlReply),
    Call(CallAction, CallReply),
    Shutdown,
}

/// Lo que no puede perderse aunque la cola esté llena. Se coalesce: pedir dos
/// veces lo mismo antes de que el actor lo vea es pedirlo una.
#[derive(Default)]
struct Flags {
    shutdown: bool,
    retry: bool,
    attach: bool,
    /// `Some(foco)`: el último foco pedido.
    focus: Option<Option<String>>,
    /// `Some(sesión)`: la última traza pedida (coalescida como el foco).
    trace: Option<Option<String>>,
}

struct Shared {
    state: Mutex<ConnectionState>,
    sessions: AtomicUsize,
    flags: Mutex<Flags>,
    wake: Notify,
}

impl Shared {
    fn flag(&self, set: impl FnOnce(&mut Flags)) {
        if let Ok(mut flags) = self.flags.lock() {
            set(&mut flags);
        }
        self.wake.notify_one();
    }

    fn take_flag(&self) -> Option<Cmd> {
        let mut flags = self.flags.lock().ok()?;
        if std::mem::take(&mut flags.shutdown) {
            return Some(Cmd::Shutdown);
        }
        if std::mem::take(&mut flags.retry) {
            return Some(Cmd::Retry);
        }
        if std::mem::take(&mut flags.attach) {
            return Some(Cmd::Attach);
        }
        if let Some(trace) = flags.trace.take() {
            return Some(Cmd::Trace(trace));
        }
        flags.focus.take().map(Cmd::Focus)
    }
}

/// Lo que la app tiene del enlace. Barato de clonar.
#[derive(Clone)]
pub struct LinkHandle {
    tx: mpsc::Sender<Cmd>,
    shared: Arc<Shared>,
}

fn gone() -> CommandError {
    CommandError::new(CommandErrorKind::NotSent, "Stratum Dot is shutting down.")
}

fn busy() -> CommandError {
    CommandError::new(
        CommandErrorKind::NotSent,
        "Too many requests at once. Nothing was sent: try again in a moment.",
    )
}

/// Encola una orden con respuesta, o dice por qué no (sin esperar a que haya sitio).
fn enqueue(tx: &mpsc::Sender<Cmd>, cmd: Cmd) -> Result<(), CommandError> {
    tx.try_send(cmd).map_err(|e| match e {
        mpsc::error::TrySendError::Full(_) => busy(),
        mpsc::error::TrySendError::Closed(_) => gone(),
    })
}

impl LinkHandle {
    pub fn connection(&self) -> ConnectionState {
        self.shared
            .state
            .lock()
            .map(|s| s.clone())
            .unwrap_or(ConnectionState::Starting)
    }

    /// Sesiones vivas que se están siguiendo.
    pub fn session_count(&self) -> usize {
        self.shared.sessions.load(Ordering::Relaxed)
    }

    /// La interfaz acaba de cargar (o de recargar): se le repite el estado de
    /// la conexión y todas las suscripciones se reabren, así que recibe una
    /// foto de cada sesión. Aquí no se guarda ninguna foto para reenviarla.
    pub fn attach(&self) {
        self.shared.flag(|f| f.attach = true);
    }

    /// Vuelve a empezar: descubrir, arrancar el daemon si hace falta, conectar.
    pub fn retry(&self) {
        self.shared.flag(|f| f.retry = true);
    }

    /// Qué sesión se está mirando: es la única que recibe el texto según se genera.
    pub fn focus(&self, session_id: Option<String>) {
        self.shared.flag(|f| f.focus = Some(session_id));
    }

    /// De qué sesión se retransmite la traza (`trace.subscribe`), o ninguna. Solo
    /// una a la vez; el enlace la reabre al reconectar (el primer `trace.records`
    /// trae `reset`). Un perfil sin `trace.*` (Dot) no hace nada.
    pub fn trace(&self, session_id: Option<String>) {
        self.shared.flag(|f| f.trace = Some(session_id));
    }

    /// Pide una foto nueva de una sesión (la interfaz no pudo aplicar un evento).
    /// Con la cola llena se descarta: es idempotente, y la foto llegará con la
    /// siguiente petición o el siguiente hueco de `seq`.
    pub fn resync_session(&self, session_id: String) {
        let _ = self.tx.try_send(Cmd::Resync(session_id));
    }

    /// Da una orden y devuelve el `status` que contesta el anfitrión de la
    /// sesión (`requested`, `resumed`, `cancelled`, `accepted`…). Que la orden
    /// se acepte **no** cambia el estado que ve la interfaz: eso llega por
    /// eventos, cuando el runtime lo alcanza.
    pub async fn control(&self, action: ControlAction) -> Result<String, CommandError> {
        let (reply, answer) = oneshot::channel();
        enqueue(&self.tx, Cmd::Control(action, reply))?;
        answer.await.unwrap_or_else(|_| Err(gone()))
    }

    /// Hace una llamada y devuelve su `result` **sin interpretar** (un DTO del
    /// protocolo, que valida quien lo recibe). Abrir una sesión o iniciar un run
    /// no cambian nada de lo que ve la interfaz: la sesión y el run aparecen por
    /// eventos, cuando su anfitrión los publica.
    pub async fn call(&self, action: CallAction) -> Result<Value, CommandError> {
        let (reply, answer) = oneshot::channel();
        enqueue(&self.tx, Cmd::Call(action, reply))?;
        answer.await.unwrap_or_else(|_| Err(gone()))
    }

    /// Dot se cierra: se suelta la conexión. El daemon y sus sesiones siguen.
    pub fn shutdown(&self) {
        self.shared.flag(|f| f.shutdown = true);
    }
}

/// Crea el enlace. Devuelve el mango y la tarea, que quien llama lanza en su
/// runtime de tokio. `sink` recibe cada [`DotEvent`], en orden.
pub fn spawn(
    config: LinkConfig,
    sink: impl Fn(DotEvent) + Send + Sync + 'static,
) -> (LinkHandle, impl Future<Output = ()> + Send + 'static) {
    let (tx, rx) = mpsc::channel(MAX_QUEUED_COMMANDS);
    let shared = Arc::new(Shared {
        state: Mutex::new(ConnectionState::Starting),
        sessions: AtomicUsize::new(0),
        flags: Mutex::new(Flags::default()),
        wake: Notify::new(),
    });
    let actor = Actor {
        autostart_armed: config.autostart,
        cfg: config,
        rx,
        sink: Box::new(sink),
        shared: shared.clone(),
        focus: None,
        trace: None,
        rejected: None,
        operations: 0,
        operation_prefix: format!(
            "dot-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ),
    };
    (LinkHandle { tx, shared }, actor.run())
}

/// Por qué terminó una espera.
enum Wake {
    Timeout,
    Retry,
    Shutdown,
}

/// Cómo terminó una conexión.
enum End {
    Shutdown,
    /// Hubo conexión lista y se perdió.
    Lost,
    /// No se llegó a conectar, o el handshake no terminó: se puede reintentar.
    Unreachable(String),
    Mismatch {
        daemon_protocol: Option<u64>,
    },
    /// El daemon no admite a este cliente: reintentar contra el mismo no sirve.
    Fatal(String),
}

enum Next {
    Backoff,
    Unavailable(String),
    Poll,
}

enum Pending {
    SubOverview { generation: u32 },
    SubSession { session_id: String, generation: u32 },
    SubTrace { session_id: String, generation: u32 },
    Unsub,
    Control { reply: ControlReply },
    Call { reply: CallReply, mutating: bool },
}

/// Lo que se contesta a una llamada que salió y se quedó sin respuesta.
fn unanswered(mutating: bool, why: &str) -> CommandError {
    if mutating {
        CommandError::new(
            CommandErrorKind::Unknown,
            format!("{why} The result is unknown: check the session before trying again."),
        )
    } else {
        CommandError::new(CommandErrorKind::NoAnswer, why)
    }
}

enum Route {
    Overview,
    Session(String),
    Trace(String),
}

/// La suscripción a la traza de una sesión (`trace.subscribe`).
struct TraceSub {
    /// Id que le dio el servidor. `None` mientras se abre.
    server_id: Option<String>,
    /// Cambia en cada apertura: la respuesta de una apertura vieja no se enlaza.
    generation: u32,
}

/// Registros que se admiten en un solo `trace.records`. El daemon lee por
/// tramos acotados, así que un lote mayor no es suyo: se rechaza entero.
pub const MAX_TRACE_RECORDS_PER_BATCH: usize = 5_000;

/// Una conexión viva y todo lo que solo vale mientras dura.
struct Conn {
    writer: WriteHalf<Stream>,
    next_id: u64,
    pending: HashMap<u64, (Pending, Instant)>,
    overview: OverviewSub,
    overview_generation: u32,
    sessions: HashMap<String, SessionSub>,
    /// Orden de la foto de conjunto; las nuevas, al final.
    order: Vec<String>,
    /// Sesiones vivas que no caben en [`MAX_FOLLOWED_SESSIONS`], por orden de
    /// llegada: se cuentan y se siguen cuando queda hueco.
    unfollowed: VecDeque<String>,
    /// Con [`FollowPolicy::Focused`]: todas las sesiones vivas según la foto de
    /// conjunto (en `order` solo está la seguida).
    live: Vec<String>,
    routes: HashMap<String, Route>,
    /// Desktop: la traza que se sigue ahora, si alguna.
    trace: Option<TraceSub>,
    trace_generation: u32,
    can_control: bool,
    request_timeout: Duration,
}

impl Conn {
    async fn send(&mut self, line: String) -> std::io::Result<()> {
        if line.len() > MAX_MESSAGE_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "frame too large",
            ));
        }
        match tokio::time::timeout(
            Duration::from_secs(5),
            self.writer.write_all(line.as_bytes()),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "write timed out",
            )),
        }
    }

    async fn request(
        &mut self,
        method: MainMethod,
        params: Value,
        pending: Pending,
    ) -> std::io::Result<()> {
        let timeout = self.request_timeout;
        self.request_within(method, params, pending, timeout).await
    }

    /// Órdenes y llamadas de la interfaz que esperan respuesta.
    fn in_flight(&self) -> usize {
        self.pending
            .values()
            .filter(|(p, _)| matches!(p, Pending::Control { .. } | Pending::Call { .. }))
            .count()
    }

    async fn request_within(
        &mut self,
        method: MainMethod,
        params: Value,
        pending: Pending,
        timeout: Duration,
    ) -> std::io::Result<()> {
        let id = self.next_id;
        self.next_id += 1;
        self.pending.insert(id, (pending, Instant::now() + timeout));
        self.send(wire::request_line(id, method, params)).await
    }

    async fn unsubscribe(&mut self, server_id: String) -> std::io::Result<()> {
        self.routes.remove(&server_id);
        self.request(
            MainMethod::EventsUnsubscribe,
            json!({ "subscriptionId": server_id }),
            Pending::Unsub,
        )
        .await
    }

    /// Abre la suscripción a la traza de una sesión (la anterior, si la hay, se cierra).
    async fn open_trace(&mut self, session_id: &str) -> std::io::Result<()> {
        self.close_trace().await?;
        self.trace_generation = self.trace_generation.wrapping_add(1);
        let generation = self.trace_generation;
        self.trace = Some(TraceSub {
            server_id: None,
            generation,
        });
        self.request(
            MainMethod::TraceSubscribe,
            json!({ "sessionId": session_id }),
            Pending::SubTrace {
                session_id: session_id.to_string(),
                generation,
            },
        )
        .await
    }

    /// Suelta la traza que se sigue. Una apertura aún en vuelo queda sin dueño:
    /// su respuesta se desecha (y se cierra) porque ya no coincide la generación.
    async fn close_trace(&mut self) -> std::io::Result<()> {
        let Some(sub) = self.trace.take() else {
            return Ok(());
        };
        if let Some(server_id) = sub.server_id {
            self.unsubscribe_trace(server_id).await?;
        }
        Ok(())
    }

    async fn unsubscribe_trace(&mut self, server_id: String) -> std::io::Result<()> {
        self.routes.remove(&server_id);
        self.request(
            MainMethod::TraceUnsubscribe,
            json!({ "subscriptionId": server_id }),
            Pending::Unsub,
        )
        .await
    }

    async fn open_overview(&mut self) -> std::io::Result<()> {
        self.overview_generation = self.overview_generation.wrapping_add(1);
        let generation = self.overview_generation;
        self.request(
            MainMethod::EventsSubscribe,
            json!({ "scope": { "kind": "overview" } }),
            Pending::SubOverview { generation },
        )
        .await
    }

    /// Abre la suscripción de una sesión seguida. Siempre pide foto (sin `sinceSeq`).
    async fn open_session(&mut self, session_id: &str) -> std::io::Result<()> {
        let Some(sub) = self.sessions.get(session_id) else {
            return Ok(());
        };
        let pending = Pending::SubSession {
            session_id: session_id.to_string(),
            generation: sub.generation,
        };
        let params = json!({ "scope": { "kind": "session", "sessionId": session_id, "volatile": sub.volatile } });
        self.request(MainMethod::EventsSubscribe, params, pending)
            .await
    }

    async fn reopen_session(&mut self, session_id: &str, volatile: bool) -> std::io::Result<()> {
        let Some(sub) = self.sessions.get_mut(session_id) else {
            return Ok(());
        };
        if let Some(stale) = sub.reopen(volatile) {
            self.unsubscribe(stale).await?;
        }
        self.open_session(session_id).await
    }

    /// Toda orden sin respuesta queda con resultado desconocido. No se reenvía.
    fn fail_pending(&mut self) {
        for (_, (pending, _)) in self.pending.drain() {
            match pending {
                Pending::Control { reply } => {
                    let _ = reply.send(Err(CommandError::new(
                        CommandErrorKind::Unknown,
                        "The connection was lost before the daemon answered. Check the run state before trying again.",
                    )));
                }
                Pending::Call { reply, mutating } => {
                    let _ = reply.send(Err(unanswered(
                        mutating,
                        "The connection was lost before the daemon answered.",
                    )));
                }
                _ => {}
            }
        }
    }
}

struct Actor {
    cfg: LinkConfig,
    rx: mpsc::Receiver<Cmd>,
    sink: Box<dyn Fn(DotEvent) + Send + Sync>,
    shared: Arc<Shared>,
    focus: Option<String>,
    /// Desktop: sesión de la que se pide la traza (sobrevive a una reconexión).
    trace: Option<String>,
    autostart_armed: bool,
    /// El daemon (pid + arranque) que rechazó a este cliente: no se le insiste.
    rejected: Option<(u32, String)>,
    /// Para dar a cada petición que cambia algo un `operationId` propio.
    operations: u64,
    operation_prefix: String,
}

fn not_connected() -> CommandError {
    CommandError::new(
        CommandErrorKind::NotSent,
        "Not connected to the Stratum daemon.",
    )
}

/// M20 — el id de un conector, como lo acepta el protocolo (`[a-z][a-z0-9-]{1,30}[a-z0-9]`).
pub fn valid_connector_id(id: &str) -> bool {
    let b = id.as_bytes();
    (3..=32).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && (b[b.len() - 1].is_ascii_lowercase() || b[b.len() - 1].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.chars().count() <= MAX_ID_CHARS
}

/// Método y parámetros de una orden, o por qué no vale.
fn control_request(action: &ControlAction) -> Result<(MainMethod, Value), CommandError> {
    let invalid = |message: &str| CommandError::new(CommandErrorKind::Invalid, message);
    let run_scoped = |session_id: &str, run_id: &Option<String>| -> Result<Value, CommandError> {
        if !valid_id(session_id) {
            return Err(invalid("Invalid session id."));
        }
        match run_id {
            Some(run) if !valid_id(run) => Err(invalid("Invalid run id.")),
            Some(run) => Ok(json!({ "sessionId": session_id, "runId": run })),
            None => Ok(json!({ "sessionId": session_id })),
        }
    };
    match action {
        ControlAction::Pause { session_id, run_id } => {
            Ok((MainMethod::RunsPause, run_scoped(session_id, run_id)?))
        }
        ControlAction::Resume { session_id, run_id } => {
            Ok((MainMethod::RunsResume, run_scoped(session_id, run_id)?))
        }
        ControlAction::Cancel { session_id, run_id } => {
            Ok((MainMethod::RunsCancel, run_scoped(session_id, run_id)?))
        }
        ControlAction::Steer {
            session_id,
            text,
            images,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            // Nunca se recorta: o cabe entero o no se envía.
            if text.chars().count() > MAX_INPUT_CHARS {
                return Err(invalid("The message is too long."));
            }
            let mut params = json!({ "sessionId": session_id, "text": text });
            add_images(&mut params, images)?;
            Ok((MainMethod::RunsSteer, params))
        }
    }
}

/// Máximo de imágenes por mensaje (`imagePaths` del protocolo).
const MAX_IMAGES: usize = 5;

/// `images` del mensaje: solo se manda si hay; 1..5 rutas no vacías de ≤ 4096.
fn add_images(params: &mut Value, images: &[String]) -> Result<(), CommandError> {
    if images.is_empty() {
        return Ok(());
    }
    if images.len() > MAX_IMAGES {
        return Err(CommandError::new(
            CommandErrorKind::Invalid,
            "Too many images.",
        ));
    }
    if images
        .iter()
        .any(|p| p.trim().is_empty() || p.chars().count() > MAX_PATH_CHARS)
    {
        return Err(CommandError::new(
            CommandErrorKind::Invalid,
            "Invalid image path.",
        ));
    }
    params["images"] = json!(images);
    Ok(())
}

/// Un campo opcional de texto: vacío es «no pedido».
fn optional(
    value: &Option<String>,
    max: usize,
    what: &str,
) -> Result<Option<String>, CommandError> {
    let Some(text) = value.as_deref().map(str::trim).filter(|t| !t.is_empty()) else {
        return Ok(None);
    };
    if text.chars().count() > max {
        return Err(CommandError::new(
            CommandErrorKind::Invalid,
            format!("The {what} is too long."),
        ));
    }
    Ok(Some(text.to_string()))
}

/// M22 — pausar, reanudar o quitar un vigilante: el id y el `operationId`.
fn watch_request(
    method: MainMethod,
    watch_id: &str,
    operation_id: &str,
) -> Result<(MainMethod, Value), CommandError> {
    if !valid_id(watch_id) {
        return Err(CommandError::new(
            CommandErrorKind::Invalid,
            "Invalid watch id.",
        ));
    }
    Ok((
        method,
        json!({ "watchId": watch_id, "operationId": operation_id }),
    ))
}

/// Método y parámetros de una llamada, o por qué no vale. Solo se comprueba
/// que quepa en el protocolo: si un directorio existe o un perfil vale lo dice
/// el daemon, que es quien manda.
fn call_request_as(
    profile: &ClientProfile,
    action: &CallAction,
    operation_id: &str,
) -> Result<(MainMethod, Value), CommandError> {
    let invalid = |message: &str| CommandError::new(CommandErrorKind::Invalid, message);
    match action {
        CallAction::OpenSession {
            cwd,
            agent,
            provider,
            model,
        } => {
            let mut params = serde_json::Map::new();
            let fields = [
                ("cwd", optional(cwd, MAX_PATH_CHARS, "directory")?),
                ("agent", optional(agent, MAX_NAME_CHARS, "agent name")?),
                (
                    "provider",
                    optional(provider, MAX_NAME_CHARS, "provider name")?,
                ),
                ("model", optional(model, MAX_NAME_CHARS, "model name")?),
            ];
            for (key, value) in fields {
                if let Some(value) = value {
                    params.insert(key.to_string(), Value::String(value));
                }
            }
            params.insert("operationId".into(), Value::String(operation_id.into()));
            Ok((MainMethod::SessionsOpen, Value::Object(params)))
        }
        CallAction::StartRun {
            session_id,
            input,
            images,
            plan,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            if input.trim().is_empty() {
                return Err(invalid("Nothing to send."));
            }
            // Nunca se recorta: o cabe entero o no se envía.
            if input.chars().count() > MAX_INPUT_CHARS {
                return Err(invalid("The message is too long."));
            }
            let mut params =
                json!({ "sessionId": session_id, "input": input, "operationId": operation_id });
            add_images(&mut params, images)?;
            // Modo plan (Desktop): omitido si no se pide; Dot pasa siempre `false`.
            if *plan {
                params["mode"] = Value::String("plan".into());
            }
            Ok((MainMethod::RunsStart, params))
        }
        CallAction::ListAgents { cwd } => Ok((
            MainMethod::AgentsList,
            match optional(cwd, MAX_PATH_CHARS, "directory")? {
                Some(cwd) => json!({ "cwd": cwd }),
                None => json!({}),
            },
        )),
        CallAction::ListModels => Ok((MainMethod::ModelsList, json!({}))),
        CallAction::ListSkills { agent, cwd } => {
            let mut params = serde_json::Map::new();
            let fields = [
                ("agent", optional(agent, MAX_NAME_CHARS, "agent name")?),
                ("cwd", optional(cwd, MAX_PATH_CHARS, "directory")?),
            ];
            for (key, value) in fields {
                if let Some(value) = value {
                    params.insert(key.to_string(), Value::String(value));
                }
            }
            Ok((MainMethod::SkillsList, Value::Object(params)))
        }
        CallAction::ListPending { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::ApprovalsList,
                json!({ "sessionId": session_id }),
            ))
        }
        CallAction::GetSession { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((MainMethod::SessionsGet, json!({ "sessionId": session_id })))
        }
        CallAction::History {
            session_id,
            before,
            limit,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            let mut params = serde_json::Map::new();
            params.insert("sessionId".into(), Value::String(session_id.clone()));
            if let Some(before) = before {
                if !valid_id(before) {
                    return Err(invalid("Invalid message id."));
                }
                params.insert("before".into(), Value::String(before.clone()));
            }
            if let Some(limit) = limit {
                if *limit == 0 || *limit > MAX_HISTORY_PAGE {
                    return Err(invalid("Invalid page size."));
                }
                params.insert("limit".into(), json!(limit));
            }
            Ok((MainMethod::SessionsHistory, Value::Object(params)))
        }
        CallAction::Context { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::SessionsContext,
                json!({ "sessionId": session_id }),
            ))
        }
        CallAction::Memory { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::SessionsMemory,
                json!({ "sessionId": session_id }),
            ))
        }
        CallAction::CloseSession { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::SessionsClose,
                json!({ "sessionId": session_id, "operationId": operation_id }),
            ))
        }
        CallAction::SetModel {
            session_id,
            model,
            provider,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            let Some(model) = optional(&Some(model.clone()), MAX_NAME_CHARS, "model name")? else {
                return Err(invalid("Choose a model."));
            };
            let mut params =
                json!({ "sessionId": session_id, "model": model, "operationId": operation_id });
            if let Some(provider) = optional(provider, MAX_NAME_CHARS, "provider name")? {
                params["provider"] = Value::String(provider);
            }
            Ok((MainMethod::SessionsSetModel, params))
        }
        CallAction::BoxStatus => Ok((MainMethod::BoxStatus, json!({}))),
        CallAction::BoxStart => Ok((MainMethod::BoxStart, json!({ "operationId": operation_id }))),
        CallAction::BoxStop => Ok((MainMethod::BoxStop, json!({ "operationId": operation_id }))),
        CallAction::BoxScreen => Ok((MainMethod::BoxScreen, json!({}))),
        CallAction::ImagesGet { image_id, offset } => {
            if !valid_image_id(image_id) {
                return Err(invalid("Invalid image id."));
            }
            let mut params = serde_json::Map::new();
            params.insert("imageId".into(), json!(image_id));
            if let Some(offset) = offset {
                if *offset > MAX_IMAGE_OFFSET {
                    return Err(invalid("Invalid image offset."));
                }
                params.insert("offset".into(), json!(offset));
            }
            Ok((MainMethod::ImagesGet, Value::Object(params)))
        }
        CallAction::RoutinesList => Ok((MainMethod::RoutinesList, json!({}))),
        CallAction::RoutinesAdd {
            name,
            schedule,
            prompt,
            model,
            enabled,
            limits,
        } => {
            let mut params = json!({
                "name": routine_text(name, MAX_ROUTINE_NAME_CHARS, "name")?,
                "schedule": routine_text(schedule, MAX_ROUTINE_SCHEDULE_CHARS, "schedule")?,
                "prompt": routine_prompt(prompt)?,
                "operationId": operation_id,
            });
            if let Some(model) = optional(model, MAX_NAME_CHARS, "model name")? {
                params["model"] = Value::String(model);
            }
            if let Some(enabled) = enabled {
                params["enabled"] = Value::Bool(*enabled);
            }
            if let Some(limits) = limits {
                if let Some(limits) = routine_limits(limits)? {
                    params["limits"] = limits;
                }
            }
            Ok((MainMethod::RoutinesAdd, params))
        }
        CallAction::RoutinesUpdate { routine_id, patch } => {
            if !valid_id(routine_id) {
                return Err(invalid("Invalid routine id."));
            }
            let mut changes = serde_json::Map::new();
            if let Some(name) = &patch.name {
                changes.insert(
                    "name".into(),
                    Value::String(routine_text(name, MAX_ROUTINE_NAME_CHARS, "name")?),
                );
            }
            if let Some(schedule) = &patch.schedule {
                changes.insert(
                    "schedule".into(),
                    Value::String(routine_text(
                        schedule,
                        MAX_ROUTINE_SCHEDULE_CHARS,
                        "schedule",
                    )?),
                );
            }
            if let Some(prompt) = &patch.prompt {
                changes.insert("prompt".into(), Value::String(routine_prompt(prompt)?));
            }
            // `null` quita el valor; poner y quitar a la vez no tiene sentido.
            if patch.clear_model && patch.model.is_some() {
                return Err(invalid("Choose a model or clear it, not both."));
            }
            if patch.clear_model {
                changes.insert("model".into(), Value::Null);
            } else if let Some(model) = optional(&patch.model, MAX_NAME_CHARS, "model name")? {
                changes.insert("model".into(), Value::String(model));
            }
            if let Some(enabled) = patch.enabled {
                changes.insert("enabled".into(), Value::Bool(enabled));
            }
            if patch.clear_limits && patch.limits.is_some() {
                return Err(invalid("Set the limits or clear them, not both."));
            }
            if patch.clear_limits {
                changes.insert("limits".into(), Value::Null);
            } else if let Some(limits) = &patch.limits {
                if let Some(limits) = routine_limits(limits)? {
                    changes.insert("limits".into(), limits);
                }
            }
            if changes.is_empty() {
                return Err(invalid("Nothing to change."));
            }
            Ok((
                MainMethod::RoutinesUpdate,
                json!({
                    "routineId": routine_id,
                    "patch": Value::Object(changes),
                    "operationId": operation_id,
                }),
            ))
        }
        CallAction::RoutinesRemove { routine_id } => {
            if !valid_id(routine_id) {
                return Err(invalid("Invalid routine id."));
            }
            Ok((
                MainMethod::RoutinesRemove,
                json!({ "routineId": routine_id, "operationId": operation_id }),
            ))
        }
        CallAction::RoutinesRun { routine_id } => {
            if !valid_id(routine_id) {
                return Err(invalid("Invalid routine id."));
            }
            Ok((
                MainMethod::RoutinesRun,
                json!({ "routineId": routine_id, "operationId": operation_id }),
            ))
        }
        CallAction::GrantsRevoke {
            session_id,
            grant_id,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            if !valid_id(grant_id) {
                return Err(invalid("Invalid grant id."));
            }
            Ok((
                MainMethod::GrantsRevoke,
                json!({
                    "sessionId": session_id,
                    "grantId": grant_id,
                    "operationId": operation_id,
                }),
            ))
        }
        CallAction::MemoryDecisions { query } => {
            // El agente lo fija el perfil: ni el shell ni el webview eligen qué memoria ven.
            let mut params = serde_json::Map::new();
            params.insert("agent".into(), json!(profile.memory_agent()));
            params.insert("limit".into(), json!(200));
            if let Some(query) = query {
                let query = query.trim();
                if query.chars().count() > MAX_MEMORY_QUERY_CHARS {
                    return Err(invalid("Search text is too long."));
                }
                if !query.is_empty() {
                    params.insert("query".into(), json!(query));
                }
            }
            Ok((MainMethod::MemoryDecisions, Value::Object(params)))
        }
        CallAction::NewCompanionConversation => Ok((
            MainMethod::SessionsOpen,
            json!({ "agent": "companion", "fresh": true, "operationId": operation_id }),
        )),
        CallAction::ChannelsStatus => Ok((MainMethod::ChannelsStatus, json!({}))),
        CallAction::ChannelsPairBegin => Ok((
            MainMethod::ChannelsPairBegin,
            json!({ "operationId": operation_id }),
        )),
        CallAction::ChannelsUnpair { user_id } => {
            if !valid_telegram_id(*user_id) {
                return Err(invalid("Invalid Telegram id."));
            }
            Ok((
                MainMethod::ChannelsUnpair,
                json!({ "userId": user_id, "operationId": operation_id }),
            ))
        }
        CallAction::ConnectorsList => Ok((MainMethod::ConnectorsList, json!({}))),
        CallAction::ConnectorsDisable { connector_id } => {
            if !valid_connector_id(connector_id) {
                return Err(invalid("Invalid connector id."));
            }
            Ok((
                MainMethod::ConnectorsDisable,
                json!({ "connectorId": connector_id, "operationId": operation_id }),
            ))
        }
        CallAction::RemindersList => Ok((MainMethod::RemindersList, json!({}))),
        CallAction::DoctorRun => Ok((MainMethod::DoctorRun, json!({}))),
        CallAction::RemindersCancel { reminder_id } => {
            if !valid_id(reminder_id) {
                return Err(invalid("Invalid reminder id."));
            }
            Ok((
                MainMethod::RemindersCancel,
                json!({ "reminderId": reminder_id, "operationId": operation_id }),
            ))
        }
        CallAction::WatchesList => Ok((MainMethod::WatchesList, json!({}))),
        CallAction::WatchesPause { watch_id } => {
            watch_request(MainMethod::WatchesPause, watch_id, operation_id)
        }
        CallAction::WatchesResume { watch_id } => {
            watch_request(MainMethod::WatchesResume, watch_id, operation_id)
        }
        CallAction::WatchesRemove { watch_id } => {
            watch_request(MainMethod::WatchesRemove, watch_id, operation_id)
        }
        CallAction::MemoryForget { decision_id } => {
            if !valid_id(decision_id) {
                return Err(invalid("Invalid decision id."));
            }
            Ok((
                MainMethod::MemoryForget,
                json!({
                    "agent": profile.memory_agent(),
                    "decisionId": decision_id,
                    "operationId": operation_id,
                }),
            ))
        }
        CallAction::MemoryProposals => Ok((
            MainMethod::MemoryProposals,
            json!({ "agent": profile.memory_agent() }),
        )),
        CallAction::MemoryDream { force } => Ok((
            MainMethod::MemoryDream,
            json!({
                "agent": profile.memory_agent(),
                "force": force,
                "operationId": operation_id,
            }),
        )),
        CallAction::MemoryApplyProposal { proposal_id } => {
            if !valid_id(proposal_id) {
                return Err(invalid("Invalid proposal id."));
            }
            Ok((
                MainMethod::MemoryApplyProposal,
                json!({
                    "agent": profile.memory_agent(),
                    "proposalId": proposal_id,
                    "operationId": operation_id,
                }),
            ))
        }
        CallAction::MemoryRejectProposal { proposal_id } => {
            if !valid_id(proposal_id) {
                return Err(invalid("Invalid proposal id."));
            }
            Ok((
                MainMethod::MemoryRejectProposal,
                json!({
                    "agent": profile.memory_agent(),
                    "proposalId": proposal_id,
                    "operationId": operation_id,
                }),
            ))
        }
        CallAction::MemoryChanges => Ok((
            MainMethod::MemoryChanges,
            json!({ "agent": profile.memory_agent() }),
        )),
        CallAction::MemoryUndoChange { change_id } => {
            if !valid_id(change_id) {
                return Err(invalid("Invalid change id."));
            }
            Ok((
                MainMethod::MemoryUndoChange,
                json!({
                    "agent": profile.memory_agent(),
                    "changeId": change_id,
                    "operationId": operation_id,
                }),
            ))
        }
        CallAction::SetAgent { session_id, agent } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            // `None` quita el perfil; un nombre en blanco no es «ninguno».
            let agent = match agent {
                None => Value::Null,
                Some(_) => Value::String(
                    optional(agent, MAX_NAME_CHARS, "agent name")?
                        .ok_or_else(|| invalid("Choose an agent profile."))?,
                ),
            };
            Ok((
                MainMethod::SessionsSetAgent,
                json!({ "sessionId": session_id, "agent": agent, "operationId": operation_id }),
            ))
        }
        CallAction::SetReadOnly {
            session_id,
            read_only,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::SessionsSetReadOnly,
                json!({ "sessionId": session_id, "readOnly": read_only, "operationId": operation_id }),
            ))
        }
        CallAction::CancelJob { session_id, job_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            if !valid_id(job_id) {
                return Err(invalid("Invalid job id."));
            }
            Ok((
                MainMethod::JobsCancel,
                json!({ "sessionId": session_id, "jobId": job_id, "operationId": operation_id }),
            ))
        }
        CallAction::GitChanges { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((MainMethod::GitChanges, json!({ "sessionId": session_id })))
        }
        CallAction::GitDiff { session_id, path } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            // Tal cual (sin recortar espacios): la valida y la confina el daemon.
            if path.is_empty() || path.chars().count() > MAX_PATH_CHARS {
                return Err(invalid("Invalid file path."));
            }
            Ok((
                MainMethod::GitDiff,
                json!({ "sessionId": session_id, "path": path }),
            ))
        }
        CallAction::BrowserScreen { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::BrowserScreen,
                json!({ "sessionId": session_id }),
            ))
        }
        CallAction::SetSessionProfile {
            session_id,
            profile,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            // Qué perfiles existen lo sabe el daemon (los de serie y los de su config).
            let profile = optional(&Some(profile.clone()), MAX_NAME_CHARS, "session profile")?
                .ok_or_else(|| invalid("Choose a session profile."))?;
            Ok((
                MainMethod::SessionsSetProfile,
                json!({ "sessionId": session_id, "profile": profile, "operationId": operation_id }),
            ))
        }
        CallAction::SessionExtensions { session_id, action } => {
            use crate::ExtensionAction::*;
            if !profile.methods().contains(&MainMethod::SessionsExtensions) {
                return Err(invalid("Extensions require the Desktop profile."));
            }
            let ok = match action {
                Catalog {} => true,
                Panel { id } => valid_id(id),
                Start { name, args } => {
                    name.starts_with('/') && name.len() <= 64 && args.chars().count() <= 8000
                }
                Poll { token } | Cancel { token } => valid_id(token),
                Answer {
                    token,
                    step,
                    values,
                } => {
                    valid_id(token)
                        && *step > 0
                        && values.len() <= 1000
                        && values.iter().all(|v| v.chars().count() <= 4000)
                }
            };
            if !valid_id(session_id) || !ok {
                return Err(invalid("Invalid plugin request."));
            }
            // Los diálogos son de esta conexión. No repetir ni guardar respuestas en la caché de operaciones.
            Ok((
                MainMethod::SessionsExtensions,
                json!({"sessionId":session_id,"action":action}),
            ))
        }
        CallAction::InspectSession { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::SessionsInspect,
                json!({ "sessionId": session_id }),
            ))
        }
        CallAction::AskSession {
            session_id,
            question,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            let question = question.trim();
            if question.is_empty() {
                return Err(invalid("Write a question."));
            }
            if question.chars().count() > MAX_ASK_CHARS {
                return Err(invalid("The question is too long."));
            }
            Ok((
                MainMethod::SessionsAsk,
                json!({ "sessionId": session_id, "question": question, "operationId": operation_id }),
            ))
        }
        CallAction::SessionTurns { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::SessionsTurns,
                json!({ "sessionId": session_id }),
            ))
        }
        CallAction::InitSession { session_id, focus } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            let mut params = json!({ "sessionId": session_id, "operationId": operation_id });
            let focus = focus.as_deref().map(str::trim).unwrap_or_default();
            if focus.chars().count() > MAX_ASK_CHARS {
                return Err(invalid("The focus is too long."));
            }
            if !focus.is_empty() {
                params["focus"] = json!(focus);
            }
            Ok((MainMethod::SessionsInit, params))
        }
        CallAction::ReloadMcp { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::SessionsReloadMcp,
                json!({ "sessionId": session_id, "operationId": operation_id }),
            ))
        }
        CallAction::BackgroundJobs { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::JobsBackground,
                json!({ "sessionId": session_id, "operationId": operation_id }),
            ))
        }
        CallAction::ProjectMemoryDecisions { session_id, query } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            // La memoria es la del proyecto de esa sesión: ni `cwd` ni `agent`.
            let mut params = serde_json::Map::new();
            params.insert("sessionId".into(), json!(session_id));
            params.insert("limit".into(), json!(200));
            if let Some(query) = query {
                let query = query.trim();
                if query.chars().count() > MAX_MEMORY_QUERY_CHARS {
                    return Err(invalid("Search text is too long."));
                }
                if !query.is_empty() {
                    params.insert("query".into(), json!(query));
                }
            }
            Ok((MainMethod::MemoryDecisions, Value::Object(params)))
        }
        CallAction::ProjectMemoryForget {
            session_id,
            decision_id,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            if !valid_id(decision_id) {
                return Err(invalid("Invalid decision id."));
            }
            Ok((
                MainMethod::MemoryForget,
                json!({
                    "sessionId": session_id,
                    "decisionId": decision_id,
                    "operationId": operation_id,
                }),
            ))
        }
        CallAction::ProjectMemoryDocuments { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::MemoryDocuments,
                json!({ "sessionId": session_id }),
            ))
        }
        // M25 fase 4 — la voz. El PCM viaja en base64; aquí solo se mira la forma
        // (no vacío, par y ≤ 64 KiB). El `seq` consecutivo y el tope de 300 s los
        // lleva el daemon, que es quien contesta el error.
        CallAction::VoiceBegin { session_id } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            Ok((
                MainMethod::VoiceBegin,
                json!({ "sessionId": session_id, "operationId": operation_id }),
            ))
        }
        CallAction::VoiceAppend {
            upload_id,
            seq,
            pcm,
        } => {
            if !valid_id(upload_id) {
                return Err(invalid("Invalid upload id."));
            }
            // PCM16: un número **par** de bytes y, como mucho, un trozo de 2 s.
            // (`% 2` y no `is_multiple_of`: el crate declara MSRV 1.77.)
            if pcm.is_empty() || pcm.len() % 2 != 0 || pcm.len() > MAX_VOICE_CHUNK_BYTES {
                return Err(invalid("Invalid audio chunk."));
            }
            Ok((
                MainMethod::VoiceAppend,
                json!({
                    "uploadId": upload_id,
                    "seq": seq,
                    "pcm": BASE64.encode(pcm),
                    "operationId": operation_id,
                }),
            ))
        }
        CallAction::VoiceEnd { upload_id } => {
            if !valid_id(upload_id) {
                return Err(invalid("Invalid upload id."));
            }
            Ok((
                MainMethod::VoiceEnd,
                json!({ "uploadId": upload_id, "operationId": operation_id }),
            ))
        }
        CallAction::VoiceCancel { upload_id } => {
            if !valid_id(upload_id) {
                return Err(invalid("Invalid upload id."));
            }
            Ok((
                MainMethod::VoiceCancel,
                json!({ "uploadId": upload_id, "operationId": operation_id }),
            ))
        }
        CallAction::BrowserNavigate {
            session_id,
            action,
            url,
        } => {
            if !valid_id(session_id) {
                return Err(invalid("Invalid session id."));
            }
            if !BROWSER_ACTIONS.contains(&action.as_str()) {
                return Err(invalid("Unknown browser action."));
            }
            let mut params = json!({
                "sessionId": session_id,
                "action": action,
                "operationId": operation_id,
            });
            match url {
                // Tal cual: qué se abre lo decide el daemon (lo local o ya aprobado).
                Some(url) => {
                    if url.is_empty() || url.chars().count() > MAX_BROWSER_URL_CHARS {
                        return Err(invalid("Invalid URL."));
                    }
                    params["url"] = Value::String(url.clone());
                }
                None if action == "goto" => return Err(invalid("goto needs a URL.")),
                None => {}
            }
            Ok((MainMethod::BrowserNavigate, params))
        }
        CallAction::MemoryReclassify {
            decision_id,
            section,
        } => {
            if !valid_id(decision_id) {
                return Err(invalid("Invalid decision id."));
            }
            if !MEMORY_SECTIONS.contains(&section.as_str()) {
                return Err(invalid("Unknown memory section."));
            }
            Ok((
                MainMethod::MemoryReclassify,
                json!({
                    "agent": profile.memory_agent(),
                    "decisionId": decision_id,
                    "type": section,
                    "operationId": operation_id,
                }),
            ))
        }
    }
}

/// M19 — las secciones de la memoria del asistente, las mismas que
/// `PROTOCOL_MEMORY_SECTIONS`. El nativo conoce el sobre, no los DTOs, pero este
/// parámetro lo fija él: el daemon rechazaría cualquier otro valor.
const MEMORY_SECTIONS: [&str; 5] = ["profile", "person", "project", "topic", "area"];

/// Lo que una persona pide al navegador de una sesión (`BROWSER_NAVIGATE_ACTIONS`).
const BROWSER_ACTIONS: [&str; 4] = ["goto", "back", "forward", "reload"];

/// Tope de la URL de `browser.navigate` (`BROWSER_NAVIGATE_LIMITS.urlChars`).
const MAX_BROWSER_URL_CHARS: usize = 2048;

/// Tope del desplazamiento de `images.get` (`SHARED_IMAGE_LIMITS`: 5 MB).
const MAX_IMAGE_OFFSET: u64 = 5 * 1024 * 1024;

/// Tope de un trozo de `voice.append` (`VOICE_UPLOAD_LIMITS.chunkBytes`): 2 s de
/// PCM16 a 16 kHz.
const MAX_VOICE_CHUNK_BYTES: usize = 65_536;

/// Un id de imagen compartida: `AAAAMMDDTHHMMSSZ-` y 16 hex en minúscula.
pub(crate) fn valid_image_id(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 33
        && b[..8].iter().all(u8::is_ascii_digit)
        && b[8] == b'T'
        && b[9..15].iter().all(u8::is_ascii_digit)
        && b[15] == b'Z'
        && b[16] == b'-'
        && b[17..]
            .iter()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))
}

/// M18 — un id de usuario de Telegram: entero y dentro de lo que JSON representa exacto.
pub(crate) fn valid_telegram_id(id: i64) -> bool {
    id.unsigned_abs() < (1u64 << 53)
}

/// Consulta de la memoria (`LIMITS.queryChars`).
const MAX_MEMORY_QUERY_CHARS: usize = 2_000;
/// `ASK_LIMITS.questionChars` del protocolo.
const MAX_ASK_CHARS: usize = 4_000;

// Topes de una rutina (`docs/protocol.md` §23): los mismos que valida el
// daemon, comprobados antes de salir para que lo que no cabe no se envíe.
const MAX_ROUTINE_NAME_CHARS: usize = 80;
const MAX_ROUTINE_SCHEDULE_CHARS: usize = 200;
const MAX_ROUTINE_PROMPT_CHARS: usize = 8_000;
const MAX_ROUTINE_ITERATIONS: u32 = 200;
const MAX_ROUTINE_TIMEOUT_MINUTES: u32 = 1_440;

/// Nombre u horario: recortado de espacios, no vacío y dentro de su tope.
fn routine_text(value: &str, max: usize, what: &str) -> Result<String, CommandError> {
    optional(&Some(value.to_string()), max, what)?.ok_or_else(|| {
        CommandError::new(CommandErrorKind::Invalid, format!("The {what} is empty."))
    })
}

/// El `prompt` viaja **tal cual** (es la definición de la persona): solo se
/// exige que no esté en blanco y que quepa.
fn routine_prompt(value: &str) -> Result<String, CommandError> {
    if value.trim().is_empty() {
        return Err(CommandError::new(
            CommandErrorKind::Invalid,
            "The prompt is empty.",
        ));
    }
    if value.chars().count() > MAX_ROUTINE_PROMPT_CHARS {
        return Err(CommandError::new(
            CommandErrorKind::Invalid,
            "The prompt is too long.",
        ));
    }
    Ok(value.to_string())
}

/// `None` si no se pide ningún tope (el objeto vacío no se envía).
fn routine_limits(limits: &RoutineLimits) -> Result<Option<Value>, CommandError> {
    let bad = |what: &str| CommandError::new(CommandErrorKind::Invalid, format!("Invalid {what}."));
    let mut out = serde_json::Map::new();
    if let Some(n) = limits.max_iterations {
        if n == 0 || n > MAX_ROUTINE_ITERATIONS {
            return Err(bad("iteration limit"));
        }
        out.insert("maxIterations".into(), json!(n));
    }
    if let Some(n) = limits.timeout_minutes {
        if n == 0 || n > MAX_ROUTINE_TIMEOUT_MINUTES {
            return Err(bad("time limit"));
        }
        out.insert("timeoutMinutes".into(), json!(n));
    }
    Ok(if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    })
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

impl Actor {
    fn emit(&self, event: DotEvent) {
        (self.sink)(event);
    }

    /// Lo que no está en el perfil de este cliente no sale (no se envía nada).
    fn allowed(&self, method: MainMethod) -> Result<(), CommandError> {
        if self.cfg.profile.allows(method) {
            Ok(())
        } else {
            Err(CommandError::new(
                CommandErrorKind::Invalid,
                "This client does not make that request.",
            ))
        }
    }

    /// La siguiente orden: primero lo anotado (cerrar, reintentar, `attach`,
    /// foco), después la cola. Se puede cancelar sin perder nada.
    async fn next_cmd(&mut self) -> Option<Cmd> {
        let shared = self.shared.clone();
        loop {
            if let Some(cmd) = shared.take_flag() {
                return Some(cmd);
            }
            tokio::select! {
                biased;
                _ = shared.wake.notified() => {}
                cmd = self.rx.recv() => return cmd,
            }
        }
    }

    fn state(&self) -> ConnectionState {
        self.shared
            .state
            .lock()
            .map(|s| s.clone())
            .unwrap_or(ConnectionState::Starting)
    }

    fn set_state(&self, next: ConnectionState) {
        {
            let Ok(mut current) = self.shared.state.lock() else {
                return;
            };
            if *current == next {
                return;
            }
            *current = next.clone();
        }
        self.cfg
            .logger
            .info(&format!("connection: {}", next.name()));
        self.emit(DotEvent::Connection { state: next });
    }

    fn backoff(&self, attempt: u32) -> Duration {
        let factor = 2u32.saturating_pow(attempt.saturating_sub(1).min(16));
        self.cfg
            .timings
            .backoff_initial
            .saturating_mul(factor)
            .min(self.cfg.timings.backoff_max)
    }

    /// Lo que se hace con una orden cuando no hay conexión.
    fn offline(&mut self, cmd: Cmd) -> Option<Wake> {
        match cmd {
            Cmd::Shutdown => return Some(Wake::Shutdown),
            Cmd::Retry => return Some(Wake::Retry),
            Cmd::Attach => self.emit(DotEvent::Connection {
                state: self.state(),
            }),
            Cmd::Focus(focus) => self.focus = focus,
            // Se recuerda: al conectar, la traza pedida se abre.
            Cmd::Trace(session_id) => self.trace = session_id,
            Cmd::Resync(_) => {}
            // No se encola para más tarde: falla en el acto.
            Cmd::Control(_, reply) => {
                let _ = reply.send(Err(not_connected()));
            }
            Cmd::Call(_, reply) => {
                let _ = reply.send(Err(not_connected()));
            }
        }
        None
    }

    /// Espera `duration` atendiendo órdenes.
    async fn idle(&mut self, duration: Duration) -> Wake {
        let sleep = tokio::time::sleep(duration);
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                _ = &mut sleep => return Wake::Timeout,
                cmd = self.next_cmd() => match cmd {
                    None => return Wake::Shutdown,
                    Some(cmd) => if let Some(wake) = self.offline(cmd) { return wake },
                },
            }
        }
    }

    /// Espera a `future` atendiendo órdenes. Un `retry` aquí no hace nada: ya
    /// se está en ello.
    async fn busy<T>(&mut self, future: impl Future<Output = T>) -> Result<T, Wake> {
        tokio::pin!(future);
        loop {
            tokio::select! {
                out = &mut future => return Ok(out),
                cmd = self.next_cmd() => match cmd {
                    None => return Err(Wake::Shutdown),
                    Some(cmd) => {
                        if let Some(Wake::Shutdown) = self.offline(cmd) {
                            return Err(Wake::Shutdown);
                        }
                    }
                },
            }
        }
    }

    async fn run(mut self) {
        self.cfg
            .logger
            .info(&format!("dot link start (protocol v{PROTOCOL_VERSION})"));
        // 0 = no se está reconectando (primer intento, o tras `retry`).
        let mut reconnecting: u32 = 0;
        loop {
            let found = discovery::locate(&self.cfg.endpoint_dir);
            let next = match found {
                Discovery::Found(endpoint) => {
                    if self.rejected.as_ref() == Some(&endpoint.identity()) {
                        Next::Poll
                    } else {
                        self.rejected = None;
                        if reconnecting == 0 {
                            self.set_state(ConnectionState::Connecting);
                        }
                        self.cfg.logger.info(&format!(
                            "discovery: found daemon pid={} version={}",
                            endpoint.pid, endpoint.version
                        ));
                        match self.session(&endpoint).await {
                            End::Shutdown => break,
                            End::Lost => {
                                reconnecting = 1;
                                self.set_state(ConnectionState::Reconnecting { attempt: 1 });
                                Next::Backoff
                            }
                            End::Unreachable(why) => Next::Unavailable(why),
                            End::Mismatch { daemon_protocol } => {
                                reconnecting = 0;
                                self.rejected = Some(endpoint.identity());
                                self.cfg.logger.warn(&format!(
                                    "protocol mismatch: dot v{PROTOCOL_VERSION}, daemon v{}",
                                    daemon_protocol
                                        .map(|p| p.to_string())
                                        .unwrap_or_else(|| "?".into())
                                ));
                                self.set_state(ConnectionState::Incompatible {
                                    client_protocol: PROTOCOL_VERSION,
                                    daemon_protocol,
                                    daemon_version: Some(endpoint.version.clone()),
                                });
                                Next::Poll
                            }
                            End::Fatal(message) => {
                                reconnecting = 0;
                                self.rejected = Some(endpoint.identity());
                                self.cfg
                                    .logger
                                    .error(&format!("connection refused: {message}"));
                                self.set_state(ConnectionState::error(message));
                                Next::Poll
                            }
                        }
                    }
                }
                Discovery::Absent => Next::Unavailable("The Stratum daemon is not running.".into()),
                Discovery::Stale { pid } => Next::Unavailable(format!(
                    "The Stratum daemon is not running (stale endpoint left by pid {pid})."
                )),
                Discovery::Invalid { reason } => Next::Unavailable(format!(
                    "The Stratum daemon endpoint cannot be read ({reason})."
                )),
                Discovery::Incompatible { protocol, version } => {
                    reconnecting = 0;
                    self.set_state(ConnectionState::Incompatible {
                        client_protocol: PROTOCOL_VERSION,
                        daemon_protocol: Some(protocol),
                        daemon_version: Some(version),
                    });
                    Next::Poll
                }
            };

            let wake = match next {
                Next::Backoff => self.idle(self.backoff(reconnecting)).await,
                Next::Poll => self.idle(self.cfg.timings.idle_poll).await,
                Next::Unavailable(why) => {
                    if reconnecting > 0 {
                        // Hubo conexión: se espera a que el daemon vuelva. No se arranca.
                        reconnecting = reconnecting.saturating_add(1);
                        self.set_state(ConnectionState::Reconnecting {
                            attempt: reconnecting,
                        });
                        self.idle(self.backoff(reconnecting)).await
                    } else if self.autostart_armed {
                        self.autostart_armed = false;
                        match self.start_daemon().await {
                            Ok(()) => Wake::Timeout,
                            Err(Some(state)) => {
                                if let ConnectionState::Error { message, .. } = &state {
                                    self.cfg
                                        .logger
                                        .error(&format!("daemon start failed: {message}"));
                                }
                                self.set_state(state);
                                self.idle(self.cfg.timings.idle_poll).await
                            }
                            Err(None) => Wake::Shutdown,
                        }
                    } else {
                        self.set_state(ConnectionState::error(why));
                        self.idle(self.cfg.timings.idle_poll).await
                    }
                }
            };
            match wake {
                Wake::Timeout => {}
                Wake::Shutdown => break,
                Wake::Retry => {
                    self.cfg.logger.info("retry requested");
                    reconnecting = 0;
                    self.autostart_armed = self.cfg.autostart;
                    self.rejected = None;
                    self.set_state(ConnectionState::Starting);
                }
            }
        }
        self.cfg
            .logger
            .info("dot link stop (the daemon keeps running)");
    }

    /// Arranca el daemon con la CLI oficial y espera a que publique un endpoint
    /// válido. `Err(Some(estado))`: el `error` que enseñar. `Err(None)`: Dot se
    /// cierra mientras tanto.
    async fn start_daemon(&mut self) -> Result<(), Option<ConnectionState>> {
        self.set_state(ConnectionState::DaemonStarting);
        self.cfg
            .logger
            .info("daemon start: running `stratum daemon start`");
        let launcher = self.cfg.launcher.clone();
        match self.busy(launcher.start()).await {
            Err(_) => return Err(None),
            Ok(Err(error)) => {
                let reason = match error {
                    LaunchError::CliMissing => Some(ErrorReason::CliMissing),
                    LaunchError::Failed(_) => None,
                };
                return Err(Some(ConnectionState::Error {
                    message: format!("Could not start the Stratum daemon: {}", error.message()),
                    reason,
                }));
            }
            Ok(Ok(())) => {}
        }
        let deadline = Instant::now() + self.cfg.timings.daemon_start_wait;
        loop {
            match discovery::locate(&self.cfg.endpoint_dir) {
                Discovery::Found(_) | Discovery::Incompatible { .. } => return Ok(()),
                _ if Instant::now() >= deadline => {
                    return Err(Some(ConnectionState::error(
                        "The Stratum daemon was started but did not come up in time.",
                    )));
                }
                _ => {}
            }
            match self.idle(Duration::from_millis(150)).await {
                Wake::Shutdown => return Err(None),
                // Ya se está arrancando: un `retry` aquí no añade nada.
                Wake::Timeout | Wake::Retry => {}
            }
        }
    }

    /// Una conexión, de principio a fin.
    async fn session(&mut self, endpoint: &Endpoint) -> End {
        let stream =
            match transport::connect(&endpoint.ipc_path, self.cfg.timings.connect_wait).await {
                Ok(stream) => stream,
                Err(e) => {
                    self.cfg
                        .logger
                        .warn(&format!("connect failed ({:?})", e.kind()));
                    return End::Unreachable("The Stratum daemon is not answering.".into());
                }
            };
        // Antes de enviar el token: ¿lo atiende el daemon que publicó el endpoint?
        match peer::verify(&stream, endpoint.pid) {
            Ok(PeerCheck::Verified) => {}
            Ok(PeerCheck::Partial { what }) => self.cfg.logger.warn(&format!(
                "peer identity: the OS did not confirm the {what} serving the channel"
            )),
            Err(mismatch) => {
                self.cfg
                    .logger
                    .error(&format!("peer identity: {mismatch}; nothing was sent"));
                return End::Fatal(
                    "The process answering on the daemon's channel is not the daemon that published the endpoint. Nothing was sent.".into(),
                );
            }
        }
        let (mut reader, writer) = tokio::io::split(stream);

        // El lector vive en su tarea: así el bucle de abajo nunca corta una lectura a medias.
        let (line_tx, mut lines) = mpsc::channel::<String>(256);
        let reader_task = tokio::spawn(async move {
            let mut decoder = LineDecoder::new(MAX_MESSAGE_BYTES);
            let mut chunk = vec![0u8; 64 * 1024];
            loop {
                let read = match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => n,
                };
                let Ok(batch) = decoder.push(&chunk[..read]) else {
                    return;
                };
                for line in batch {
                    if line_tx.send(line).await.is_err() {
                        return;
                    }
                }
            }
        });
        let _reader_guard = AbortOnDrop(reader_task);

        let mut conn = Conn {
            writer,
            next_id: 2,
            pending: HashMap::new(),
            overview: OverviewSub::default(),
            overview_generation: 0,
            sessions: HashMap::new(),
            order: Vec::new(),
            unfollowed: VecDeque::new(),
            live: Vec::new(),
            routes: HashMap::new(),
            trace: None,
            trace_generation: 0,
            can_control: false,
            request_timeout: self.cfg.timings.request_timeout,
        };

        // --- handshake: lo primero y lo único hasta que termina bien ---------
        let hello = wire::request_line(
            1,
            MainMethod::CoreHello,
            json!({
                "protocol": PROTOCOL_VERSION,
                "token": endpoint.token.expose(),
                "client": {
                    "kind": self.cfg.profile.kind(),
                    "name": self.cfg.profile.name(),
                    "version": self.cfg.client_version,
                },
                // Mínima autoridad: observar y conducir runs. Nunca `approver`.
                "roles": ["operator"],
            }),
        );
        if conn.send(hello).await.is_err() {
            return End::Unreachable("The Stratum daemon closed the connection.".into());
        }
        let handshake_timeout = self.cfg.timings.handshake_timeout;
        let answer = self
            .busy(async {
                let deadline = Instant::now() + handshake_timeout;
                loop {
                    match tokio::time::timeout_at(deadline, lines.recv()).await {
                        Err(_) | Ok(None) => return None,
                        Ok(Some(line)) => match wire::classify(&line) {
                            Incoming::Response { id: 1, outcome } => return Some(outcome),
                            Incoming::ConnectionError(error) => return Some(Err(error)),
                            _ => {}
                        },
                    }
                }
            })
            .await;
        let hello = match answer {
            Err(_) => return End::Shutdown,
            Ok(None) => {
                return End::Unreachable(
                    "The Stratum daemon did not complete the handshake.".into(),
                )
            }
            Ok(Some(Err(WireError { code, protocol, .. }))) => {
                return match code.as_str() {
                    "PROTOCOL_MISMATCH" => End::Mismatch {
                        daemon_protocol: protocol,
                    },
                    "UNAUTHORIZED" | "FORBIDDEN" => {
                        End::Fatal(format!("The Stratum daemon rejected this client ({code})."))
                    }
                    _ => End::Unreachable(format!("The handshake failed ({code}).")),
                };
            }
            Ok(Some(Ok(result))) => result,
        };
        // El servidor aceptó, pero dice hablar otra versión: tampoco vale.
        let protocol = hello.get("protocol").and_then(Value::as_u64);
        if protocol != Some(PROTOCOL_VERSION) {
            return End::Mismatch {
                daemon_protocol: protocol,
            };
        }
        let capabilities = strings(hello.get("capabilities"));
        if !capabilities.iter().any(|c| c == "observe") {
            return End::Fatal(
                "The Stratum daemon did not grant this client the right to observe.".into(),
            );
        }
        conn.can_control = capabilities.iter().any(|c| c == "control");
        let server = hello.get("server");
        let text = |key: &str| {
            server
                .and_then(|s| s.get(key))
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string()
        };
        let server_revision = server
            .and_then(|s| s.get("revision"))
            .and_then(Value::as_u64);
        self.cfg.logger.info(&format!(
            "connected: daemon {} revision={} capabilities=[{}]",
            text("version"),
            server_revision.map_or("none".to_string(), |r| r.to_string()),
            capabilities.join(",")
        ));
        self.set_state(ConnectionState::Connected {
            server_version: text("version"),
            server_platform: text("platform"),
            server_revision,
            protocol: PROTOCOL_VERSION,
            capabilities,
            features: strings(hello.get("features")),
        });

        // --- suscripciones y bucle --------------------------------------------
        let end = match conn.open_overview().await {
            Err(_) => End::Lost,
            Ok(()) => match self.start_trace(&mut conn).await {
                Err(_) => End::Lost,
                Ok(()) => self.pump(&mut conn, &mut lines).await,
            },
        };
        conn.fail_pending();
        match &end {
            End::Lost => self.cfg.logger.warn("disconnected from the daemon"),
            End::Shutdown => self
                .cfg
                .logger
                .info("closing the connection (dot is quitting)"),
            _ => {}
        }
        end
    }

    async fn pump(&mut self, conn: &mut Conn, lines: &mut mpsc::Receiver<String>) -> End {
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        loop {
            let step = tokio::select! {
                line = lines.recv() => match line {
                    None => return End::Lost,
                    Some(line) => self.on_line(conn, &line).await,
                },
                cmd = self.next_cmd() => match cmd {
                    None => return End::Shutdown,
                    Some(cmd) => self.on_cmd(conn, cmd).await,
                },
                _ = tick.tick() => self.expire(conn),
            };
            match step {
                Ok(None) => {}
                Ok(Some(end)) => return end,
                Err(_) => return End::Lost,
            }
        }
    }

    /// Vence lo que lleva demasiado sin respuesta.
    fn expire(&mut self, conn: &mut Conn) -> std::io::Result<Option<End>> {
        let now = Instant::now();
        let late: Vec<u64> = conn
            .pending
            .iter()
            .filter(|(_, (_, at))| *at <= now)
            .map(|(id, _)| *id)
            .collect();
        for id in late {
            match conn.pending.remove(&id) {
                Some((Pending::Control { reply }, _)) => {
                    let _ = reply.send(Err(CommandError::new(
                        CommandErrorKind::Unknown,
                        "The daemon did not answer in time. Check the run state before trying again.",
                    )));
                }
                Some((Pending::Call { reply, mutating }, _)) => {
                    let _ = reply.send(Err(unanswered(
                        mutating,
                        "The daemon did not answer in time.",
                    )));
                }
                // Sin la suscripción de conjunto no se ve nada: se empieza de nuevo.
                Some((Pending::SubOverview { .. }, _)) => return Ok(Some(End::Lost)),
                Some((Pending::SubSession { session_id, .. }, _)) => {
                    self.cfg
                        .logger
                        .warn(&format!("subscription timed out session={session_id}"));
                }
                Some((
                    Pending::SubTrace {
                        session_id,
                        generation,
                    },
                    _,
                )) => {
                    self.cfg.logger.warn(&format!(
                        "trace subscription timed out session={session_id}"
                    ));
                    if conn.trace.as_ref().map(|t| t.generation) == Some(generation) {
                        conn.trace = None;
                        self.trace = None;
                        self.emit(DotEvent::TraceUnavailable {
                            session_id,
                            code: "TIMEOUT".into(),
                            reason: None,
                        });
                    }
                }
                Some((Pending::Unsub, _)) | None => {}
            }
        }
        Ok(None)
    }

    fn publish_sessions(&self, conn: &Conn) {
        let ids = match self.cfg.profile.follow() {
            FollowPolicy::All => &conn.order,
            FollowPolicy::Focused => &conn.live,
        };
        self.shared.sessions.store(ids.len(), Ordering::Relaxed);
        self.emit(DotEvent::Sessions {
            session_ids: ids.clone(),
            unfollowed: conn.unfollowed.len(),
        });
    }

    /// Una sesión nueva en la foto de conjunto. `true` si cambió la lista.
    async fn joined(&mut self, conn: &mut Conn, session_id: &str) -> std::io::Result<bool> {
        match self.cfg.profile.follow() {
            FollowPolicy::All => self.follow(conn, session_id).await,
            FollowPolicy::Focused => {
                if conn.live.iter().any(|id| id == session_id) {
                    return Ok(false);
                }
                conn.live.push(session_id.to_string());
                if self.focus.as_deref() == Some(session_id) {
                    self.follow(conn, session_id).await?;
                }
                Ok(true)
            }
        }
    }

    /// Una sesión que deja de existir. `true` si cambió la lista.
    async fn left(&mut self, conn: &mut Conn, session_id: &str) -> std::io::Result<bool> {
        match self.cfg.profile.follow() {
            FollowPolicy::All => self.unfollow(conn, session_id).await,
            FollowPolicy::Focused => {
                self.unfollow(conn, session_id).await?;
                let before = conn.live.len();
                conn.live.retain(|id| id != session_id);
                Ok(conn.live.len() != before)
            }
        }
    }

    /// Si hay hueco, se siguen sesiones que esperaban. `true` si cambió algo.
    async fn promote(&mut self, conn: &mut Conn) -> std::io::Result<bool> {
        let mut changed = false;
        while conn.sessions.len() < MAX_FOLLOWED_SESSIONS {
            let Some(id) = conn.unfollowed.pop_front() else {
                break;
            };
            changed |= self.follow(conn, &id).await?;
        }
        Ok(changed)
    }

    async fn follow(&mut self, conn: &mut Conn, session_id: &str) -> std::io::Result<bool> {
        if conn.sessions.contains_key(session_id) {
            return Ok(false);
        }
        if conn.sessions.len() >= MAX_FOLLOWED_SESSIONS {
            if conn.unfollowed.iter().any(|id| id == session_id)
                || conn.unfollowed.len() >= MAX_UNFOLLOWED_TRACKED
            {
                return Ok(false);
            }
            self.cfg.logger.warn(&format!(
                "too many live sessions: not following {session_id}"
            ));
            conn.unfollowed.push_back(session_id.to_string());
            return Ok(true);
        }
        let volatile = self.focus.as_deref() == Some(session_id);
        conn.sessions
            .insert(session_id.to_string(), SessionSub::new(volatile));
        conn.order.push(session_id.to_string());
        conn.open_session(session_id).await?;
        Ok(true)
    }

    async fn unfollow(&mut self, conn: &mut Conn, session_id: &str) -> std::io::Result<bool> {
        let Some(sub) = conn.sessions.remove(session_id) else {
            let before = conn.unfollowed.len();
            conn.unfollowed.retain(|id| id != session_id);
            return Ok(conn.unfollowed.len() != before);
        };
        conn.order.retain(|id| id != session_id);
        if let Some(server_id) = sub.server_id {
            conn.unsubscribe(server_id).await?;
        }
        Ok(true)
    }

    /// Abre la traza pedida, si el perfil la tiene y hay una sesión a la que seguirla.
    async fn start_trace(&mut self, conn: &mut Conn) -> std::io::Result<()> {
        let Some(session_id) = self.trace.clone() else {
            return Ok(());
        };
        if self.allowed(MainMethod::TraceSubscribe).is_err() || !valid_id(&session_id) {
            return Ok(());
        }
        conn.open_trace(&session_id).await
    }

    /// Un `trace.records` de la suscripción de traza. Solo se mira el sobre
    /// (`sessionId`, `reset`, `format`, `records`): cada registro pasa sin
    /// interpretar. Si no lo cumple, la traza se suelta y se dice: reabrirla es
    /// decisión de la interfaz (no hay bucle), y trae `reset`.
    async fn on_trace_records(
        &mut self,
        conn: &mut Conn,
        session_id: &str,
        mut params: Value,
    ) -> std::io::Result<()> {
        let valid = params.get("sessionId").and_then(Value::as_str) == Some(session_id)
            && params.get("reset").map(Value::is_boolean).unwrap_or(false)
            && params.get("format").and_then(Value::as_u64).is_some()
            && params
                .get("records")
                .and_then(Value::as_array)
                .map(|r| r.len() <= MAX_TRACE_RECORDS_PER_BATCH && r.iter().all(Value::is_object))
                .unwrap_or(false);
        if !valid {
            self.cfg.logger.warn(&format!(
                "invalid trace batch session={session_id}: trace dropped"
            ));
            conn.close_trace().await?;
            // Ya no se pide: volver a pedirla (otra vez la misma) la reabre.
            self.trace = None;
            self.emit(DotEvent::TraceUnavailable {
                session_id: session_id.to_string(),
                code: "INVALID_TRACE".into(),
                reason: None,
            });
            return Ok(());
        }
        let records = match params.get_mut("records").map(Value::take) {
            Some(Value::Array(records)) => records,
            _ => return Ok(()),
        };
        self.emit(DotEvent::TraceRecords {
            session_id: session_id.to_string(),
            reset: params["reset"].as_bool().unwrap_or(false),
            format: params["format"].as_u64().unwrap_or(0),
            records,
        });
        Ok(())
    }

    async fn on_line(&mut self, conn: &mut Conn, line: &str) -> std::io::Result<Option<End>> {
        match wire::classify(line) {
            Incoming::Ignored => {}
            Incoming::Request { id } => conn.send(wire::method_not_found_line(&id)).await?,
            Incoming::ConnectionError(error) => {
                self.cfg.logger.warn(&format!(
                    "daemon reported a connection error ({})",
                    error.code
                ));
            }
            Incoming::Response { id, outcome } => {
                let Some((pending, _)) = conn.pending.remove(&id) else {
                    return Ok(None);
                };
                return self.on_response(conn, pending, outcome).await;
            }
            Incoming::Notification { method, mut params } => {
                if method == "goodbye" {
                    let reason = params
                        .get("reason")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown");
                    self.cfg
                        .logger
                        .info(&format!("daemon said goodbye ({reason})"));
                    return Ok(None);
                }
                let Some(subscription) = params.get("subscriptionId").and_then(Value::as_str)
                else {
                    return Ok(None);
                };
                let session_id = match conn.routes.get(subscription) {
                    None => return Ok(None),
                    Some(Route::Overview) => None,
                    Some(Route::Session(id)) => Some(id.clone()),
                    Some(Route::Trace(id)) => {
                        // Lo único que el daemon manda por una suscripción de traza
                        // son sus lotes; el sobre se comprueba dentro (Rust no nombra
                        // eventos: la ruta ya dice de qué suscripción viene).
                        let id = id.clone();
                        self.on_trace_records(conn, &id, params).await?;
                        return Ok(None);
                    }
                };
                match (method.as_str(), session_id) {
                    ("overview", None) => {
                        if self.cfg.profile.forward_overview() {
                            self.emit(DotEvent::Overview {
                                overview: params["overview"].clone(),
                            });
                        }
                        let ids = conn.overview.on_overview(&params["overview"]);
                        self.reconcile(conn, ids).await?;
                    }
                    ("events", None) => {
                        let events = params
                            .get("events")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        if self.cfg.profile.forward_overview() && !events.is_empty() {
                            self.emit(DotEvent::OverviewEvents {
                                events: events.clone(),
                            });
                        }
                        let mut changed = false;
                        for change in conn.overview.on_events(&events) {
                            changed |= match change {
                                Membership::Opened(id) => self.joined(conn, &id).await?,
                                Membership::Closed(id) => self.left(conn, &id).await?,
                            };
                        }
                        changed |= self.promote(conn).await?;
                        if changed {
                            self.publish_sessions(conn);
                        }
                    }
                    ("events", Some(session_id)) => {
                        let events = match params.get_mut("events").map(Value::take) {
                            Some(Value::Array(events)) => events,
                            _ => return Ok(None),
                        };
                        let Some(sub) = conn.sessions.get_mut(&session_id) else {
                            return Ok(None);
                        };
                        let (deliver, resync) = sub.on_events(&session_id, events);
                        let volatile = sub.volatile;
                        if !deliver.is_empty() {
                            self.emit(DotEvent::Events {
                                session_id: session_id.clone(),
                                events: deliver,
                            });
                        }
                        if resync {
                            self.cfg.logger.warn(&format!(
                                "subscription resync session={session_id} reason=seq-gap"
                            ));
                            conn.reopen_session(&session_id, volatile).await?;
                        }
                    }
                    ("snapshot", Some(session_id)) => {
                        let snapshot = params
                            .get_mut("snapshot")
                            .map(Value::take)
                            .unwrap_or(Value::Null);
                        let Some(sub) = conn.sessions.get_mut(&session_id) else {
                            return Ok(None);
                        };
                        if sub.on_snapshot(&session_id, &snapshot) {
                            self.emit(DotEvent::Snapshot {
                                session_id,
                                snapshot,
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(None)
    }

    /// La foto de conjunto dice qué sesiones hay: se siguen esas y solo esas
    /// (con [`FollowPolicy::Focused`], de esas solo la enfocada).
    async fn reconcile(&mut self, conn: &mut Conn, mut ids: Vec<String>) -> std::io::Result<()> {
        if self.cfg.profile.follow() == FollowPolicy::Focused {
            let keep = self.focus.clone().filter(|id| ids.contains(id));
            let followed: Vec<String> = conn.order.clone();
            for id in followed {
                if Some(&id) != keep.as_ref() {
                    self.unfollow(conn, &id).await?;
                }
            }
            conn.live = ids;
            if let Some(id) = keep {
                self.follow(conn, &id).await?;
            }
            self.cfg
                .logger
                .info(&format!("overview: {} live session(s)", conn.live.len()));
            self.publish_sessions(conn);
            return Ok(());
        }
        conn.unfollowed.clear();
        if ids.len() > MAX_FOLLOWED_SESSIONS {
            self.cfg.logger.warn(&format!(
                "too many live sessions ({}): following the first {MAX_FOLLOWED_SESSIONS}",
                ids.len()
            ));
            conn.unfollowed = ids
                .split_off(MAX_FOLLOWED_SESSIONS)
                .into_iter()
                .take(MAX_UNFOLLOWED_TRACKED)
                .collect();
        }
        let gone: Vec<String> = conn
            .order
            .iter()
            .filter(|id| !ids.contains(id))
            .cloned()
            .collect();
        for id in gone {
            self.unfollow(conn, &id).await?;
        }
        for id in &ids {
            self.follow(conn, id).await?;
        }
        conn.order = ids;
        self.cfg
            .logger
            .info(&format!("overview: {} live session(s)", conn.order.len()));
        self.publish_sessions(conn);
        Ok(())
    }

    async fn on_response(
        &mut self,
        conn: &mut Conn,
        pending: Pending,
        outcome: Result<Value, WireError>,
    ) -> std::io::Result<Option<End>> {
        let subscription_id = |result: &Value| {
            result
                .get("subscriptionId")
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        match pending {
            Pending::Unsub => {}
            Pending::SubOverview { generation } => match outcome {
                Err(error) => {
                    return Ok(Some(End::Fatal(format!(
                        "The Stratum daemon refused the overview subscription ({}).",
                        error.code
                    ))));
                }
                Ok(result) => {
                    let Some(server_id) = subscription_id(&result) else {
                        return Ok(Some(End::Lost));
                    };
                    if generation != conn.overview_generation {
                        // Se reabrió mientras tanto: esta ya no es la buena.
                        conn.unsubscribe(server_id).await?;
                    } else {
                        conn.routes.insert(server_id.clone(), Route::Overview);
                        conn.overview.server_id = Some(server_id);
                    }
                }
            },
            Pending::SubSession {
                session_id,
                generation,
            } => {
                let current = conn.sessions.get(&session_id).map(|s| s.generation);
                match outcome {
                    Ok(result) => {
                        let Some(server_id) = subscription_id(&result) else {
                            return Ok(None);
                        };
                        if current == Some(generation) {
                            conn.routes
                                .insert(server_id.clone(), Route::Session(session_id.clone()));
                            if let Some(sub) = conn.sessions.get_mut(&session_id) {
                                sub.server_id = Some(server_id);
                            }
                        } else {
                            conn.unsubscribe(server_id).await?;
                        }
                    }
                    Err(error) if current == Some(generation) => {
                        // La sesión ya no existe (o no se puede seguir): deja de contarse.
                        self.cfg.logger.warn(&format!(
                            "cannot follow session={session_id} ({})",
                            error.code
                        ));
                        conn.sessions.remove(&session_id);
                        conn.order.retain(|id| id != &session_id);
                        self.promote(conn).await?;
                        self.publish_sessions(conn);
                    }
                    Err(_) => {}
                }
            }
            Pending::SubTrace {
                session_id,
                generation,
            } => {
                let current = conn.trace.as_ref().map(|t| t.generation);
                match outcome {
                    Ok(result) => {
                        let Some(server_id) = subscription_id(&result) else {
                            return Ok(None);
                        };
                        if current == Some(generation) {
                            conn.routes
                                .insert(server_id.clone(), Route::Trace(session_id));
                            if let Some(sub) = conn.trace.as_mut() {
                                sub.server_id = Some(server_id);
                            }
                        } else {
                            conn.unsubscribe_trace(server_id).await?;
                        }
                    }
                    Err(error) if current == Some(generation) => {
                        // La traza de una sesión par la escribe su proceso, o la
                        // sesión ya no existe: se dice, no se reintenta.
                        self.cfg.logger.warn(&format!(
                            "cannot follow the trace of session={session_id} ({})",
                            error.code
                        ));
                        conn.trace = None;
                        self.trace = None;
                        self.emit(DotEvent::TraceUnavailable {
                            session_id,
                            code: error.code,
                            reason: error.reason,
                        });
                    }
                    Err(_) => {}
                }
            }
            Pending::Control { reply } => {
                let answer = match outcome {
                    Ok(result) => Ok(result
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("ok")
                        .to_string()),
                    Err(error) => Err(CommandError {
                        kind: CommandErrorKind::Rejected,
                        code: Some(error.code),
                        reason: error.reason,
                        message: error.message,
                    }),
                };
                let _ = reply.send(answer);
            }
            Pending::Call { reply, .. } => {
                // El resultado es un DTO del protocolo: pasa sin tocar.
                let _ = reply.send(outcome.map_err(|error| CommandError {
                    kind: CommandErrorKind::Rejected,
                    code: Some(error.code),
                    reason: error.reason,
                    message: error.message,
                }));
            }
        }
        Ok(None)
    }

    async fn on_cmd(&mut self, conn: &mut Conn, cmd: Cmd) -> std::io::Result<Option<End>> {
        match cmd {
            Cmd::Shutdown => return Ok(Some(End::Shutdown)),
            // Ya hay conexión: reintentar no tiene nada que hacer.
            Cmd::Retry => self.emit(DotEvent::Connection {
                state: self.state(),
            }),
            Cmd::Attach => {
                self.emit(DotEvent::Connection {
                    state: self.state(),
                });
                // Todo se reabre: la interfaz recibe una foto de cada sesión.
                let followed: Vec<String> = conn.order.clone();
                for id in followed {
                    self.unfollow(conn, &id).await?;
                }
                if let Some(server_id) = conn.overview.server_id.take() {
                    conn.unsubscribe(server_id).await?;
                }
                conn.overview = OverviewSub::default();
                conn.open_overview().await?;
                // La interfaz recargó: la traza también vuelve a empezar (con `reset`).
                conn.close_trace().await?;
                self.start_trace(conn).await?;
            }
            Cmd::Trace(session_id) => {
                if session_id == self.trace {
                    return Ok(None);
                }
                self.trace = session_id;
                conn.close_trace().await?;
                self.start_trace(conn).await?;
            }
            Cmd::Focus(focus) if self.cfg.profile.follow() == FollowPolicy::Focused => {
                if focus == self.focus {
                    return Ok(None);
                }
                let previous = std::mem::replace(&mut self.focus, focus.clone());
                // Solo se sigue lo que se mira: la anterior se suelta entera.
                if let Some(id) = previous {
                    self.unfollow(conn, &id).await?;
                }
                if let Some(id) = focus {
                    if conn.live.contains(&id) {
                        self.follow(conn, &id).await?;
                    }
                }
            }
            Cmd::Focus(focus) => {
                if focus == self.focus {
                    return Ok(None);
                }
                let previous = std::mem::replace(&mut self.focus, focus.clone());
                if let Some(id) = previous {
                    if conn.sessions.get(&id).map(|s| s.volatile).unwrap_or(false) {
                        conn.reopen_session(&id, false).await?;
                    }
                }
                if let Some(id) = focus {
                    conn.reopen_session(&id, true).await?;
                }
            }
            Cmd::Resync(session_id) => {
                if let Some(volatile) = conn.sessions.get(&session_id).map(|s| s.volatile) {
                    self.cfg.logger.info(&format!(
                        "subscription resync session={session_id} reason=requested"
                    ));
                    conn.reopen_session(&session_id, volatile).await?;
                }
            }
            // Acotado: con demasiado en vuelo, no sale nada más.
            Cmd::Control(_, reply) if conn.in_flight() >= MAX_IN_FLIGHT => {
                let _ = reply.send(Err(busy()));
            }
            Cmd::Call(_, reply) if conn.in_flight() >= MAX_IN_FLIGHT => {
                let _ = reply.send(Err(busy()));
            }
            Cmd::Control(action, reply) => {
                let request = if conn.can_control {
                    control_request(&action)
                        .and_then(|(method, params)| self.allowed(method).map(|_| (method, params)))
                } else {
                    Err(CommandError::new(
                        CommandErrorKind::NotSent,
                        "The Stratum daemon did not grant this client the right to control runs.",
                    ))
                };
                match request {
                    Err(error) => {
                        let _ = reply.send(Err(error));
                    }
                    Ok((method, params)) => {
                        self.cfg.logger.info(&format!("control: {}", action.name()));
                        conn.request(method, params, Pending::Control { reply })
                            .await?;
                    }
                }
            }
            Cmd::Call(action, reply) => {
                let mutating = action.mutating();
                let request = if mutating && !conn.can_control {
                    Err(CommandError::new(
                        CommandErrorKind::NotSent,
                        "The Stratum daemon did not grant this client the right to control sessions.",
                    ))
                } else {
                    self.operations += 1;
                    let operation_id = format!("{}-{}", self.operation_prefix, self.operations);
                    call_request_as(&self.cfg.profile, &action, &operation_id)
                        .and_then(|(method, params)| self.allowed(method).map(|_| (method, params)))
                };
                match request {
                    Err(error) => {
                        let _ = reply.send(Err(error));
                    }
                    Ok((method, params)) => {
                        // Sin el contenido: ni el mensaje ni la ruta van al log. La
                        // pantalla de la caja se pide cada poco: no llena el log.
                        // Tampoco la memoria: ni la consulta ni lo recordado. Los
                        // cambios del proyecto se piden tras cada turno (y el diff
                        // nombra un fichero): tampoco.
                        if !matches!(
                            action,
                            CallAction::BoxScreen
                                | CallAction::ImagesGet { .. }
                                | CallAction::Memory { .. }
                                | CallAction::MemoryDecisions { .. }
                                | CallAction::GitChanges { .. }
                                | CallAction::GitDiff { .. }
                                | CallAction::BrowserScreen { .. }
                                // M25 fase 4: un trozo de audio, aunque solo fuera su
                                // tamaño. El audio no va al log, nunca.
                                | CallAction::VoiceAppend { .. }
                        ) {
                            self.cfg.logger.info(&format!("call: {}", action.name()));
                        }
                        let timeout = match action {
                            // Las tres pueden montar la sesión o arrancar sus servers MCP.
                            CallAction::OpenSession { .. }
                            | CallAction::InitSession { .. }
                            | CallAction::ReloadMcp { .. } => self.cfg.timings.open_timeout,
                            CallAction::BoxStart | CallAction::BoxStop => {
                                self.cfg.timings.box_timeout
                            }
                            CallAction::NewCompanionConversation => self.cfg.timings.fresh_timeout,
                            CallAction::MemoryDream { .. } => self.cfg.timings.dream_timeout,
                            CallAction::DoctorRun => self.cfg.timings.doctor_timeout,
                            // La primera nota arranca el worker y carga el modelo.
                            CallAction::VoiceEnd { .. } => self.cfg.timings.voice_timeout,
                            CallAction::AskSession { .. } => self.cfg.timings.ask_timeout,
                            _ => self.cfg.timings.request_timeout,
                        };
                        conn.request_within(
                            method,
                            params,
                            Pending::Call { reply, mutating },
                            timeout,
                        )
                        .await?;
                    }
                }
            }
        }
        Ok(None)
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Lo que pide Dot (casi todo es igual para los dos perfiles).
    fn call_request(
        action: &CallAction,
        operation_id: &str,
    ) -> Result<(MainMethod, Value), CommandError> {
        call_request_as(&ClientProfile::DOT, action, operation_id)
    }
    use crate::state::RoutinePatch;

    #[test]
    fn las_ordenes_se_traducen_a_su_metodo() {
        let (method, params) = control_request(&ControlAction::Pause {
            session_id: "ses_1".into(),
            run_id: Some("run_1".into()),
        })
        .unwrap();
        assert_eq!(method, MainMethod::RunsPause);
        assert_eq!(params, json!({ "sessionId": "ses_1", "runId": "run_1" }));

        let (method, params) = control_request(&ControlAction::Steer {
            session_id: "ses_1".into(),
            text: "hola".into(),
            images: Vec::new(),
        })
        .unwrap();
        assert_eq!(method, MainMethod::RunsSteer);
        assert_eq!(params, json!({ "sessionId": "ses_1", "text": "hola" }));

        let (method, params) = control_request(&ControlAction::Cancel {
            session_id: "ses_1".into(),
            run_id: None,
        })
        .unwrap();
        assert_eq!(method, MainMethod::RunsCancel);
        assert_eq!(params, json!({ "sessionId": "ses_1" }));
    }

    #[test]
    fn las_llamadas_se_traducen_a_su_metodo() {
        let (method, params) = call_request(
            &CallAction::OpenSession {
                cwd: Some("  /work/proj ".into()),
                agent: Some(String::new()),
                provider: None,
                model: Some("m1".into()),
            },
            "op-1",
        )
        .unwrap();
        assert_eq!(method, MainMethod::SessionsOpen);
        // Lo vacío no se pide; nunca viaja un `env`, un `resume` ni nada más.
        assert_eq!(
            params,
            json!({ "cwd": "/work/proj", "model": "m1", "operationId": "op-1" })
        );

        let (method, params) = call_request(
            &CallAction::OpenSession {
                cwd: None,
                agent: None,
                provider: None,
                model: None,
            },
            "op-2",
        )
        .unwrap();
        assert_eq!(method, MainMethod::SessionsOpen);
        assert_eq!(params, json!({ "operationId": "op-2" }));

        let (method, params) = call_request(
            &CallAction::StartRun {
                session_id: "ses_1".into(),
                input: "hola\nmundo".into(),
                images: Vec::new(),
                plan: false,
            },
            "op-3",
        )
        .unwrap();
        assert_eq!(method, MainMethod::RunsStart);
        assert_eq!(
            params,
            json!({ "sessionId": "ses_1", "input": "hola\nmundo", "operationId": "op-3" })
        );

        let (method, params) = call_request(&CallAction::ListModels, "x").unwrap();
        assert_eq!((method, params), (MainMethod::ModelsList, json!({})));
        let (method, params) = call_request(
            &CallAction::ListAgents {
                cwd: Some("/w".into()),
            },
            "x",
        )
        .unwrap();
        assert_eq!(
            (method, params),
            (MainMethod::AgentsList, json!({ "cwd": "/w" }))
        );
        let (method, params) = call_request(
            &CallAction::ListSkills {
                agent: Some("assistant".into()),
                cwd: None,
            },
            "x",
        )
        .unwrap();
        assert_eq!(
            (method, params),
            (MainMethod::SkillsList, json!({ "agent": "assistant" }))
        );
        let (method, params) = call_request(
            &CallAction::ListSkills {
                agent: None,
                cwd: None,
            },
            "x",
        )
        .unwrap();
        assert_eq!((method, params), (MainMethod::SkillsList, json!({})));
        let (_, params) = call_request(
            &CallAction::ListSkills {
                agent: Some("a".into()),
                cwd: Some("/w".into()),
            },
            "x",
        )
        .unwrap();
        assert_eq!(params, json!({ "agent": "a", "cwd": "/w" }));
    }

    #[test]
    fn la_traza_es_solo_de_desktop() {
        // Panel de trayectoria: la traza de la sesión que se mira, solo lectura.
        for method in [MainMethod::TraceSubscribe, MainMethod::TraceUnsubscribe] {
            assert!(ClientProfile::DESKTOP.allows(method));
            // El perfil solo resta: Dot no gana nada que no use.
            assert!(!ClientProfile::DOT.allows(method));
        }
    }

    #[test]
    fn el_modo_codigo_es_solo_de_desktop_y_cada_llamada_va_a_su_metodo() {
        let desktop = |action: &CallAction, op: &str| {
            call_request_as(&ClientProfile::DESKTOP, action, op).unwrap()
        };
        // Perfil de agente: un nombre, o `null` para quitarlo; en blanco no es «ninguno».
        let set = |agent: Option<&str>| CallAction::SetAgent {
            session_id: "ses_1".into(),
            agent: agent.map(str::to_string),
        };
        assert_eq!(
            desktop(&set(Some(" revisor ")), "op-1"),
            (
                MainMethod::SessionsSetAgent,
                json!({ "sessionId": "ses_1", "agent": "revisor", "operationId": "op-1" })
            )
        );
        assert_eq!(
            desktop(&set(None), "op-2").1,
            json!({ "sessionId": "ses_1", "agent": null, "operationId": "op-2" })
        );
        assert_eq!(
            call_request(&set(Some("  ")), "op").unwrap_err().kind,
            CommandErrorKind::Invalid
        );
        let long = "x".repeat(MAX_NAME_CHARS + 1);
        assert!(call_request(&set(Some(&long)), "op").is_err());
        let read_only = CallAction::SetReadOnly {
            session_id: "ses_1".into(),
            read_only: true,
        };
        assert_eq!(
            desktop(&read_only, "op-3"),
            (
                MainMethod::SessionsSetReadOnly,
                json!({ "sessionId": "ses_1", "readOnly": true, "operationId": "op-3" })
            )
        );
        let cancel = CallAction::CancelJob {
            session_id: "ses_1".into(),
            job_id: "job_1".into(),
        };
        assert_eq!(
            desktop(&cancel, "op-4"),
            (
                MainMethod::JobsCancel,
                json!({ "sessionId": "ses_1", "jobId": "job_1", "operationId": "op-4" })
            )
        );
        for bad in [
            CallAction::CancelJob {
                session_id: "ses_1".into(),
                job_id: String::new(),
            },
            CallAction::CancelJob {
                session_id: "x".repeat(MAX_ID_CHARS + 1),
                job_id: "job".into(),
            },
        ] {
            assert!(call_request(&bad, "op").is_err());
        }
        // Lo de git solo lee: sin `operationId`, y el diff con la ruta tal cual.
        let changes = CallAction::GitChanges {
            session_id: "ses_1".into(),
        };
        assert_eq!(
            desktop(&changes, "op"),
            (MainMethod::GitChanges, json!({ "sessionId": "ses_1" }))
        );
        let diff = |path: String| CallAction::GitDiff {
            session_id: "ses_1".into(),
            path,
        };
        assert_eq!(
            desktop(&diff("src/a b.ts".into()), "op"),
            (
                MainMethod::GitDiff,
                json!({ "sessionId": "ses_1", "path": "src/a b.ts" })
            )
        );
        for bad in [String::new(), "x".repeat(MAX_PATH_CHARS + 1)] {
            assert!(call_request(&diff(bad), "op").is_err());
        }
        // El perfil de sesión se cambia (con `operationId`); inspeccionar solo lee.
        let profile = |name: &str| CallAction::SetSessionProfile {
            session_id: "ses_1".into(),
            profile: name.into(),
        };
        assert_eq!(
            desktop(&profile(" infra "), "op-5"),
            (
                MainMethod::SessionsSetProfile,
                json!({ "sessionId": "ses_1", "profile": "infra", "operationId": "op-5" })
            )
        );
        assert!(call_request(&profile("  "), "op").is_err());
        assert!(call_request(&profile(&"x".repeat(MAX_NAME_CHARS + 1)), "op").is_err());
        let extensions = CallAction::SessionExtensions {
            session_id: "ses_1".into(),
            action: crate::ExtensionAction::Panel { id: "demo".into() },
        };
        assert_eq!(
            desktop(&extensions, "op"),
            (
                MainMethod::SessionsExtensions,
                json!({"sessionId":"ses_1","action":{"kind":"panel","id":"demo"}})
            )
        );
        assert!(extensions.mutating());
        assert!(call_request(&extensions, "op").is_err());
        assert!(serde_json::from_value::<crate::ExtensionAction>(
            json!({"kind":"start","name":"/x","args":"","path":"otro"})
        )
        .is_err());
        let inspect = CallAction::InspectSession {
            session_id: "ses_1".into(),
        };
        assert_eq!(
            desktop(&inspect, "op"),
            (MainMethod::SessionsInspect, json!({ "sessionId": "ses_1" }))
        );
        assert!(call_request(
            &CallAction::InspectSession {
                session_id: String::new()
            },
            "op"
        )
        .is_err());
        assert!(profile("code").mutating() && !inspect.mutating());
        // La pregunta lateral: recortada, con `operationId` (gasta modelo).
        let ask = |q: &str| CallAction::AskSession {
            session_id: "ses_1".into(),
            question: q.into(),
        };
        assert_eq!(
            desktop(&ask("  ¿qué hiciste?  "), "op-6"),
            (
                MainMethod::SessionsAsk,
                json!({ "sessionId": "ses_1", "question": "¿qué hiciste?", "operationId": "op-6" })
            )
        );
        assert!(call_request(&ask("   "), "op").is_err());
        assert!(call_request(&ask(&"x".repeat(MAX_ASK_CHARS + 1)), "op").is_err());
        let turns = CallAction::SessionTurns {
            session_id: "ses_1".into(),
        };
        assert_eq!(
            desktop(&turns, "op"),
            (MainMethod::SessionsTurns, json!({ "sessionId": "ses_1" }))
        );
        let background = CallAction::BackgroundJobs {
            session_id: "ses_1".into(),
        };
        assert_eq!(
            desktop(&background, "op-7"),
            (
                MainMethod::JobsBackground,
                json!({ "sessionId": "ses_1", "operationId": "op-7" })
            )
        );
        // `/init`: el foco es opcional y va recortado; el prompt no sale de aquí.
        let init = |focus: Option<&str>| CallAction::InitSession {
            session_id: "ses_1".into(),
            focus: focus.map(str::to_string),
        };
        for empty in [None, Some("  ")] {
            assert_eq!(
                desktop(&init(empty), "op-9"),
                (
                    MainMethod::SessionsInit,
                    json!({ "sessionId": "ses_1", "operationId": "op-9" })
                )
            );
        }
        assert_eq!(
            desktop(&init(Some(" los tests ")), "op-9").1,
            json!({ "sessionId": "ses_1", "focus": "los tests", "operationId": "op-9" })
        );
        assert!(call_request(&init(Some(&"x".repeat(MAX_ASK_CHARS + 1))), "op").is_err());
        let reload = CallAction::ReloadMcp {
            session_id: "ses_1".into(),
        };
        assert_eq!(
            desktop(&reload, "op-10"),
            (
                MainMethod::SessionsReloadMcp,
                json!({ "sessionId": "ses_1", "operationId": "op-10" })
            )
        );
        assert!(init(None).mutating() && reload.mutating());
        // La memoria del proyecto va por la sesión: nunca con `agent` ni con una ruta.
        let decisions = |query: Option<&str>| CallAction::ProjectMemoryDecisions {
            session_id: "ses_1".into(),
            query: query.map(str::to_string),
        };
        assert_eq!(
            desktop(&decisions(None), "op"),
            (
                MainMethod::MemoryDecisions,
                json!({ "sessionId": "ses_1", "limit": 200 })
            )
        );
        assert_eq!(
            desktop(&decisions(Some(" pnpm ")), "op").1,
            json!({ "sessionId": "ses_1", "limit": 200, "query": "pnpm" })
        );
        let forget = CallAction::ProjectMemoryForget {
            session_id: "ses_1".into(),
            decision_id: "dec_1".into(),
        };
        assert_eq!(
            desktop(&forget, "op-8"),
            (
                MainMethod::MemoryForget,
                json!({ "sessionId": "ses_1", "decisionId": "dec_1", "operationId": "op-8" })
            )
        );
        let documents = CallAction::ProjectMemoryDocuments {
            session_id: "ses_1".into(),
        };
        assert_eq!(
            desktop(&documents, "op"),
            (MainMethod::MemoryDocuments, json!({ "sessionId": "ses_1" }))
        );
        for bad in [
            CallAction::ProjectMemoryDecisions {
                session_id: String::new(),
                query: None,
            },
            CallAction::ProjectMemoryForget {
                session_id: "ses_1".into(),
                decision_id: String::new(),
            },
            CallAction::SessionTurns {
                session_id: String::new(),
            },
            CallAction::BackgroundJobs {
                session_id: String::new(),
            },
            CallAction::InitSession {
                session_id: String::new(),
                focus: None,
            },
            CallAction::ReloadMcp {
                session_id: String::new(),
            },
        ] {
            assert!(call_request(&bad, "op").is_err());
        }
        assert!(ask("x").mutating() && background.mutating() && forget.mutating());
        assert!(!turns.mutating() && !decisions(None).mutating() && !documents.mutating());
        for m in [
            MainMethod::SessionsAsk,
            MainMethod::SessionsTurns,
            MainMethod::JobsBackground,
            MainMethod::MemoryDocuments,
            MainMethod::SessionsInit,
            MainMethod::SessionsReloadMcp,
        ] {
            assert!(DESKTOP_METHODS.contains(&m), "{m:?}");
            assert!(!DOT_METHODS.contains(&m), "{m:?}");
        }
        assert!(set(None).mutating() && read_only.mutating() && cancel.mutating());
        assert!(!changes.mutating() && !diff("a".into()).mutating());
        for m in [
            MainMethod::SessionsSetAgent,
            MainMethod::SessionsSetReadOnly,
            MainMethod::JobsCancel,
            MainMethod::GitChanges,
            MainMethod::GitDiff,
            MainMethod::SessionsSetProfile,
            MainMethod::SessionsInspect,
        ] {
            assert!(DESKTOP_METHODS.contains(&m), "{m:?}");
            // El perfil solo resta: Dot no conduce sesiones de código.
            assert!(!DOT_METHODS.contains(&m), "{m:?}");
        }
    }

    #[test]
    fn el_navegador_es_solo_de_desktop_con_acciones_cerradas() {
        let desktop = |action: &CallAction, op: &str| {
            call_request_as(&ClientProfile::DESKTOP, action, op).unwrap()
        };
        let screen = CallAction::BrowserScreen {
            session_id: "ses_1".into(),
        };
        assert_eq!(
            desktop(&screen, "op"),
            (MainMethod::BrowserScreen, json!({ "sessionId": "ses_1" }))
        );
        assert!(!screen.mutating());
        let nav = |action: &str, url: Option<&str>| CallAction::BrowserNavigate {
            session_id: "ses_1".into(),
            action: action.into(),
            url: url.map(String::from),
        };
        assert_eq!(
            desktop(&nav("goto", Some("http://localhost:3000/")), "op-1"),
            (
                MainMethod::BrowserNavigate,
                json!({
                    "sessionId": "ses_1",
                    "action": "goto",
                    "url": "http://localhost:3000/",
                    "operationId": "op-1"
                })
            )
        );
        assert_eq!(
            desktop(&nav("back", None), "op-2"),
            (
                MainMethod::BrowserNavigate,
                json!({ "sessionId": "ses_1", "action": "back", "operationId": "op-2" })
            )
        );
        assert!(nav("reload", None).mutating());
        let long = format!("http://localhost/{}", "x".repeat(MAX_BROWSER_URL_CHARS));
        for bad in [
            nav("open", Some("http://localhost/")),
            nav("GOTO", Some("http://localhost/")),
            nav("goto", None),
            nav("goto", Some("")),
            nav("goto", Some(&long)),
            CallAction::BrowserNavigate {
                session_id: String::new(),
                action: "reload".into(),
                url: None,
            },
        ] {
            assert_eq!(
                call_request(&bad, "op").unwrap_err().kind,
                CommandErrorKind::Invalid
            );
        }
        for m in [MainMethod::BrowserScreen, MainMethod::BrowserNavigate] {
            assert!(DESKTOP_METHODS.contains(&m), "{m:?}");
            // El perfil solo resta: Dot no tiene el navegador del agente.
            assert!(!DOT_METHODS.contains(&m), "{m:?}");
            assert!(!ClientProfile::DOT.allows(m), "{m:?}");
        }
    }

    #[test]
    fn el_modo_plan_solo_viaja_si_se_pide() {
        let start = |plan: bool| CallAction::StartRun {
            session_id: "ses_1".into(),
            input: "planea".into(),
            images: Vec::new(),
            plan,
        };
        let (_, params) = call_request(&start(false), "op").unwrap();
        assert!(params.get("mode").is_none());
        let (_, params) = call_request(&start(true), "op").unwrap();
        assert_eq!(params["mode"], json!("plan"));
    }

    #[test]
    fn la_caja_solo_se_consulta_arranca_o_para_y_solo_desde_dot() {
        let (method, params) = call_request(&CallAction::BoxStatus, "op").unwrap();
        assert_eq!((method, params), (MainMethod::BoxStatus, json!({})));
        let (method, params) = call_request(&CallAction::BoxStart, "op-1").unwrap();
        assert_eq!(
            (method, params),
            (MainMethod::BoxStart, json!({ "operationId": "op-1" }))
        );
        let (method, params) = call_request(&CallAction::BoxStop, "op-2").unwrap();
        assert_eq!(
            (method, params),
            (MainMethod::BoxStop, json!({ "operationId": "op-2" }))
        );
        // M15: ver su pantalla es una consulta sin parámetros.
        let (method, params) = call_request(&CallAction::BoxScreen, "op").unwrap();
        assert_eq!((method, params), (MainMethod::BoxScreen, json!({})));
        assert!(CallAction::BoxStart.mutating() && CallAction::BoxStop.mutating());
        assert!(!CallAction::BoxStatus.mutating() && !CallAction::BoxScreen.mutating());
        for m in [
            MainMethod::BoxStatus,
            MainMethod::BoxStart,
            MainMethod::BoxStop,
            MainMethod::BoxScreen,
        ] {
            assert!(DOT_METHODS.contains(&m), "{m:?}");
            // Desktop no tiene caja: es de Dot (PRD §23).
            assert!(!DESKTOP_METHODS.contains(&m), "{m:?}");
        }
    }

    #[test]
    fn las_rutinas_viajan_campo_a_campo_y_las_mutaciones_con_operation_id() {
        let (method, params) = call_request(&CallAction::RoutinesList, "op").unwrap();
        assert_eq!((method, params), (MainMethod::RoutinesList, json!({})));

        let (method, params) = call_request(
            &CallAction::RoutinesAdd {
                name: "  Resumen ".into(),
                schedule: "1d".into(),
                prompt: "  Resume mis correos\n".into(),
                model: Some("m".into()),
                enabled: Some(false),
                limits: Some(RoutineLimits {
                    max_iterations: Some(20),
                    timeout_minutes: None,
                }),
            },
            "op-1",
        )
        .unwrap();
        assert_eq!(method, MainMethod::RoutinesAdd);
        // El nombre se recorta; el prompt viaja tal cual.
        assert_eq!(
            params,
            json!({
                "name": "Resumen", "schedule": "1d", "prompt": "  Resume mis correos\n",
                "model": "m", "enabled": false, "limits": { "maxIterations": 20 },
                "operationId": "op-1",
            })
        );

        let (method, params) = call_request(
            &CallAction::RoutinesUpdate {
                routine_id: "rt_1".into(),
                patch: RoutinePatch {
                    enabled: Some(true),
                    clear_model: true,
                    clear_limits: true,
                    ..RoutinePatch::default()
                },
            },
            "op-2",
        )
        .unwrap();
        assert_eq!(method, MainMethod::RoutinesUpdate);
        assert_eq!(
            params,
            json!({
                "routineId": "rt_1",
                "patch": { "enabled": true, "model": null, "limits": null },
                "operationId": "op-2",
            })
        );
        let (_, params) = call_request(
            &CallAction::RoutinesRemove {
                routine_id: "rt_1".into(),
            },
            "op-3",
        )
        .unwrap();
        assert_eq!(
            params,
            json!({ "routineId": "rt_1", "operationId": "op-3" })
        );
        let (_, params) = call_request(
            &CallAction::RoutinesRun {
                routine_id: "rt_1".into(),
            },
            "op-4",
        )
        .unwrap();
        assert_eq!(
            params,
            json!({ "routineId": "rt_1", "operationId": "op-4" })
        );

        // M17: revocar una concesión lleva sesión, id y operationId.
        let revoke = CallAction::GrantsRevoke {
            session_id: "ses_1".into(),
            grant_id: "grt_1".into(),
        };
        let (method, params) = call_request(&revoke, "op-5").unwrap();
        assert_eq!(method, MainMethod::GrantsRevoke);
        assert_eq!(
            params,
            json!({ "sessionId": "ses_1", "grantId": "grt_1", "operationId": "op-5" })
        );
        assert!(revoke.mutating());
        let long = "x".repeat(MAX_ID_CHARS + 1);
        for (session_id, grant_id) in [("", "grt_1"), ("ses_1", ""), ("ses_1", long.as_str())] {
            let bad = CallAction::GrantsRevoke {
                session_id: session_id.into(),
                grant_id: grant_id.into(),
            };
            assert!(call_request(&bad, "op").is_err());
        }
        assert!(DOT_METHODS.contains(&MainMethod::GrantsRevoke));
        assert!(DESKTOP_METHODS.contains(&MainMethod::GrantsRevoke));

        // Las imágenes compartidas: id y desplazamiento validados antes de salir.
        let image_id = "20261105T101500Z-0123456789abcdef";
        let first = CallAction::ImagesGet {
            image_id: image_id.into(),
            offset: None,
        };
        let (method, params) = call_request(&first, "op").unwrap();
        assert_eq!(method, MainMethod::ImagesGet);
        assert_eq!(params, json!({ "imageId": image_id }));
        assert!(!first.mutating());
        let next = CallAction::ImagesGet {
            image_id: image_id.into(),
            offset: Some(MAX_IMAGE_OFFSET),
        };
        assert_eq!(
            call_request(&next, "op").unwrap().1,
            json!({ "imageId": image_id, "offset": MAX_IMAGE_OFFSET })
        );
        let past = CallAction::ImagesGet {
            image_id: image_id.into(),
            offset: Some(MAX_IMAGE_OFFSET + 1),
        };
        assert!(call_request(&past, "op").is_err());
        for bad in [
            "",
            "../etc/passwd",
            "20261105T101500Z-0123456789ABCDEF",
            "20261105T101500Z-0123456789abcde",
            "20261105T101500Z-0123456789abcdef0",
            "2026110ST101500Z-0123456789abcdef",
            "20261105t101500Z-0123456789abcdef",
        ] {
            let bad = CallAction::ImagesGet {
                image_id: bad.into(),
                offset: Some(0),
            };
            assert!(call_request(&bad, "op").is_err());
        }
        assert!(DOT_METHODS.contains(&MainMethod::ImagesGet));
        assert!(!DESKTOP_METHODS.contains(&MainMethod::ImagesGet));

        // M17: el inspector de memoria fija el agente y recorta la consulta.
        let latest = CallAction::MemoryDecisions { query: None };
        let (method, params) = call_request(&latest, "op-6").unwrap();
        assert_eq!(method, MainMethod::MemoryDecisions);
        assert_eq!(params, json!({ "agent": "companion", "limit": 200 }));
        assert!(!latest.mutating());
        let blank = CallAction::MemoryDecisions {
            query: Some("   ".into()),
        };
        assert_eq!(
            call_request(&blank, "op").unwrap().1,
            json!({ "agent": "companion", "limit": 200 })
        );
        let searched = CallAction::MemoryDecisions {
            query: Some("  postgres  ".into()),
        };
        assert_eq!(
            call_request(&searched, "op").unwrap().1,
            json!({ "agent": "companion", "limit": 200, "query": "postgres" })
        );
        let too_long = CallAction::MemoryDecisions {
            query: Some("x".repeat(MAX_MEMORY_QUERY_CHARS + 1)),
        };
        assert!(call_request(&too_long, "op").is_err());
        let forget = CallAction::MemoryForget {
            decision_id: "dec_1".into(),
        };
        let (method, params) = call_request(&forget, "op-7").unwrap();
        assert_eq!(method, MainMethod::MemoryForget);
        assert_eq!(
            params,
            json!({ "agent": "companion", "decisionId": "dec_1", "operationId": "op-7" })
        );
        assert!(forget.mutating());
        for bad in ["".to_string(), "x".repeat(MAX_ID_CHARS + 1)] {
            let bad = CallAction::MemoryForget { decision_id: bad };
            assert!(call_request(&bad, "op").is_err());
        }
        // M19: reclasificar manda una sección conocida de la memoria del perfil.
        let reclassify = CallAction::MemoryReclassify {
            decision_id: "dec_1".into(),
            section: "person".into(),
        };
        let (method, params) = call_request(&reclassify, "op-9").unwrap();
        assert_eq!(method, MainMethod::MemoryReclassify);
        assert_eq!(
            params,
            json!({
                "agent": "companion",
                "decisionId": "dec_1",
                "type": "person",
                "operationId": "op-9"
            })
        );
        assert!(reclassify.mutating());
        for (id, section) in [("", "person"), ("dec_1", "bug_fix"), ("dec_1", "")] {
            let bad = CallAction::MemoryReclassify {
                decision_id: id.into(),
                section: section.into(),
            };
            assert!(call_request(&bad, "op").is_err(), "{id}/{section}");
        }
        assert_eq!(
            call_request_as(&ClientProfile::DESKTOP, &reclassify, "op-11")
                .unwrap()
                .1["agent"],
            "assistant"
        );
        // M19 fase 5: dreaming. Proponer y aplicar son órdenes distintas; el agente lo fija el perfil.
        let proposals = call_request(&CallAction::MemoryProposals, "op-12").unwrap();
        assert_eq!(proposals.0, MainMethod::MemoryProposals);
        assert_eq!(proposals.1, json!({ "agent": "companion" }));
        assert!(!CallAction::MemoryProposals.mutating());
        let dream = CallAction::MemoryDream { force: true };
        let (method, params) = call_request(&dream, "op-13").unwrap();
        assert_eq!(method, MainMethod::MemoryDream);
        assert_eq!(
            params,
            json!({ "agent": "companion", "force": true, "operationId": "op-13" })
        );
        assert!(dream.mutating());
        let apply = CallAction::MemoryApplyProposal {
            proposal_id: "prop_1".into(),
        };
        let (method, params) = call_request(&apply, "op-14").unwrap();
        assert_eq!(method, MainMethod::MemoryApplyProposal);
        assert_eq!(
            params,
            json!({ "agent": "companion", "proposalId": "prop_1", "operationId": "op-14" })
        );
        assert!(apply.mutating());
        let reject = CallAction::MemoryRejectProposal {
            proposal_id: "prop_1".into(),
        };
        assert_eq!(
            call_request(&reject, "op-15").unwrap().0,
            MainMethod::MemoryRejectProposal
        );
        assert!(reject.mutating());
        for bad in ["".to_string(), "x".repeat(MAX_ID_CHARS + 1)] {
            assert!(call_request(
                &CallAction::MemoryApplyProposal {
                    proposal_id: bad.clone()
                },
                "op"
            )
            .is_err());
            assert!(
                call_request(&CallAction::MemoryRejectProposal { proposal_id: bad }, "op").is_err()
            );
        }
        assert_eq!(
            call_request_as(&ClientProfile::DESKTOP, &dream, "op-16")
                .unwrap()
                .1["agent"],
            "assistant"
        );
        // Los cambios del agente en su memoria: la lista no cambia nada; deshacer, sí, y no se repite.
        let changes = call_request(&CallAction::MemoryChanges, "op-17").unwrap();
        assert_eq!(changes.0, MainMethod::MemoryChanges);
        assert_eq!(changes.1, json!({ "agent": "companion" }));
        assert!(!CallAction::MemoryChanges.mutating());
        let undo = CallAction::MemoryUndoChange {
            change_id: "chg_20261120_abc123".into(),
        };
        let (method, params) = call_request(&undo, "op-18").unwrap();
        assert_eq!(method, MainMethod::MemoryUndoChange);
        assert_eq!(
            params,
            json!({
                "agent": "companion",
                "changeId": "chg_20261120_abc123",
                "operationId": "op-18"
            })
        );
        assert!(undo.mutating());
        for bad in ["".to_string(), "x".repeat(MAX_ID_CHARS + 1)] {
            assert!(call_request(&CallAction::MemoryUndoChange { change_id: bad }, "op").is_err());
        }
        assert_eq!(
            call_request_as(&ClientProfile::DESKTOP, &undo, "op-19")
                .unwrap()
                .1["agent"],
            "assistant"
        );
        for method in [
            MainMethod::MemoryProposals,
            MainMethod::MemoryDream,
            MainMethod::MemoryApplyProposal,
            MainMethod::MemoryRejectProposal,
            MainMethod::MemoryChanges,
            MainMethod::MemoryUndoChange,
        ] {
            assert!(DOT_METHODS.contains(&method));
            assert!(DESKTOP_METHODS.contains(&method));
        }
        for method in [
            MainMethod::MemoryDecisions,
            MainMethod::MemoryForget,
            MainMethod::MemoryReclassify,
            MainMethod::SessionsMemory,
        ] {
            assert!(DOT_METHODS.contains(&method));
        }
        // Desktop pide las mismas, pero de la memoria del asistente: la fija su perfil.
        for method in [
            MainMethod::MemoryDecisions,
            MainMethod::MemoryForget,
            MainMethod::MemoryReclassify,
        ] {
            assert!(DESKTOP_METHODS.contains(&method));
        }
        let desktop = |action: &CallAction| {
            call_request_as(&ClientProfile::DESKTOP, action, "op-8")
                .unwrap()
                .1
        };
        assert_eq!(
            desktop(&CallAction::MemoryDecisions {
                query: Some("viaje".into())
            }),
            json!({ "agent": "assistant", "limit": 200, "query": "viaje" })
        );
        assert_eq!(
            desktop(&CallAction::MemoryForget {
                decision_id: "dec_2".into()
            }),
            json!({ "agent": "assistant", "decisionId": "dec_2", "operationId": "op-8" })
        );

        // M18: el canal de Telegram. Estado sin parámetros; pedir código y
        // desemparejar cambian algo; emparejar de verdad no está en la principal.
        // M20 — listar (solo lectura) y desactivar (solo resta) van por la principal.
        let (method, _) = call_request(&CallAction::ConnectorsList, "op").unwrap();
        assert_eq!(method, MainMethod::ConnectorsList);
        assert!(!CallAction::ConnectorsList.mutating());
        let disable = CallAction::ConnectorsDisable {
            connector_id: "renfe".into(),
        };
        let (method, params) = call_request(&disable, "op-9").unwrap();
        assert_eq!(method, MainMethod::ConnectorsDisable);
        assert_eq!(
            params,
            json!({ "connectorId": "renfe", "operationId": "op-9" })
        );
        assert!(disable.mutating());
        let bad = CallAction::ConnectorsDisable {
            connector_id: "../etc".into(),
        };
        assert!(call_request(&bad, "op").is_err());
        // M21: los recordatorios del asistente. Listar es una consulta; cancelar
        // cambia algo y solo está en el perfil de Dot (crearlos no es de un cliente).
        let (method, params) = call_request(&CallAction::RemindersList, "op").unwrap();
        assert_eq!(method, MainMethod::RemindersList);
        assert_eq!(params, json!({}));
        assert!(!CallAction::RemindersList.mutating());
        let cancel = CallAction::RemindersCancel {
            reminder_id: "rem_abc1234567".into(),
        };
        let (method, params) = call_request(&cancel, "op-12").unwrap();
        assert_eq!(method, MainMethod::RemindersCancel);
        assert_eq!(
            params,
            json!({ "reminderId": "rem_abc1234567", "operationId": "op-12" })
        );
        assert!(cancel.mutating());
        assert!(call_request(
            &CallAction::RemindersCancel {
                reminder_id: String::new()
            },
            "op"
        )
        .is_err());
        for method in [MainMethod::RemindersList, MainMethod::RemindersCancel] {
            assert!(DOT_METHODS.contains(&method));
            assert!(!DESKTOP_METHODS.contains(&method));
        }
        // M23: el diagnóstico es una consulta sin parámetros, solo de Dot.
        let (method, params) = call_request(&CallAction::DoctorRun, "op").unwrap();
        assert_eq!(method, MainMethod::DoctorRun);
        assert_eq!(params, json!({}));
        assert!(!CallAction::DoctorRun.mutating());
        assert!(DOT_METHODS.contains(&MainMethod::DoctorRun));
        assert!(!DESKTOP_METHODS.contains(&MainMethod::DoctorRun));
        assert!(Timings::default().doctor_timeout >= Duration::from_secs(30));
        // M22: los vigilantes. Listar es una consulta; pausar, reanudar y quitar
        // cambian algo (con `operationId`) y solo están en el perfil de Dot.
        let (method, params) = call_request(&CallAction::WatchesList, "op").unwrap();
        assert_eq!(method, MainMethod::WatchesList);
        assert_eq!(params, json!({}));
        assert!(!CallAction::WatchesList.mutating());
        for (action, expected) in [
            (
                CallAction::WatchesPause {
                    watch_id: "wat_abc1234567".into(),
                },
                MainMethod::WatchesPause,
            ),
            (
                CallAction::WatchesResume {
                    watch_id: "wat_abc1234567".into(),
                },
                MainMethod::WatchesResume,
            ),
            (
                CallAction::WatchesRemove {
                    watch_id: "wat_abc1234567".into(),
                },
                MainMethod::WatchesRemove,
            ),
        ] {
            let (method, params) = call_request(&action, "op-13").unwrap();
            assert_eq!(method, expected);
            assert_eq!(
                params,
                json!({ "watchId": "wat_abc1234567", "operationId": "op-13" })
            );
            assert!(action.mutating());
        }
        assert!(call_request(
            &CallAction::WatchesPause {
                watch_id: String::new()
            },
            "op"
        )
        .is_err());
        for method in [
            MainMethod::WatchesList,
            MainMethod::WatchesPause,
            MainMethod::WatchesResume,
            MainMethod::WatchesRemove,
        ] {
            assert!(DOT_METHODS.contains(&method));
            assert!(!DESKTOP_METHODS.contains(&method));
        }
        let (method, params) = call_request(&CallAction::ChannelsStatus, "op").unwrap();
        assert_eq!(method, MainMethod::ChannelsStatus);
        assert_eq!(params, json!({}));
        assert!(!CallAction::ChannelsStatus.mutating());
        let (method, params) = call_request(&CallAction::ChannelsPairBegin, "op-10").unwrap();
        assert_eq!(method, MainMethod::ChannelsPairBegin);
        assert_eq!(params, json!({ "operationId": "op-10" }));
        assert!(CallAction::ChannelsPairBegin.mutating());
        let unpair = CallAction::ChannelsUnpair { user_id: 42 };
        let (method, params) = call_request(&unpair, "op-11").unwrap();
        assert_eq!(method, MainMethod::ChannelsUnpair);
        assert_eq!(params, json!({ "userId": 42, "operationId": "op-11" }));
        assert!(unpair.mutating());
        let huge = CallAction::ChannelsUnpair { user_id: i64::MAX };
        assert!(call_request(&huge, "op").is_err());
        for method in [
            MainMethod::ChannelsStatus,
            MainMethod::ChannelsPairBegin,
            MainMethod::ChannelsUnpair,
        ] {
            assert!(DOT_METHODS.contains(&method));
            assert!(!DESKTOP_METHODS.contains(&method));
        }
        assert!(!MainMethod::ALL
            .iter()
            .any(|m| crate::wire::WireMethod::name(*m) == "channels.pairConfirm"));

        // Cierre de M14: la conversación nueva fija agente y `fresh`, y cambia algo.
        let fresh = CallAction::NewCompanionConversation;
        let (method, params) = call_request(&fresh, "op-9").unwrap();
        assert_eq!(method, MainMethod::SessionsOpen);
        assert_eq!(
            params,
            json!({ "agent": "companion", "fresh": true, "operationId": "op-9" })
        );
        assert!(fresh.mutating());

        // Solo la consulta no cambia nada.
        assert!(!CallAction::RoutinesList.mutating());
        for action in [
            CallAction::RoutinesRemove {
                routine_id: "r".into(),
            },
            CallAction::RoutinesRun {
                routine_id: "r".into(),
            },
        ] {
            assert!(action.mutating());
        }
        // Solo desde Dot.
        for m in [
            MainMethod::RoutinesList,
            MainMethod::RoutinesAdd,
            MainMethod::RoutinesUpdate,
            MainMethod::RoutinesRemove,
            MainMethod::RoutinesRun,
        ] {
            assert!(DOT_METHODS.contains(&m), "{m:?}");
            assert!(!DESKTOP_METHODS.contains(&m), "{m:?}");
        }
    }

    #[test]
    fn una_nota_de_voz_lleva_el_audio_en_base64_y_solo_sale_desde_dot() {
        // Abrir la nota: la sesión solo dice en qué traza se anota.
        let begin = CallAction::VoiceBegin {
            session_id: "ses_1".into(),
        };
        let (method, params) = call_request(&begin, "op-20").unwrap();
        assert_eq!(method, MainMethod::VoiceBegin);
        assert_eq!(
            params,
            json!({ "sessionId": "ses_1", "operationId": "op-20" })
        );
        assert!(begin.mutating());
        assert!(call_request(
            &CallAction::VoiceBegin {
                session_id: String::new()
            },
            "op"
        )
        .is_err());

        // Un trozo: PCM16 LE crudo entra, base64 sale (con su `seq`).
        let append = CallAction::VoiceAppend {
            upload_id: "upl_1".into(),
            seq: 0,
            pcm: b"hell".to_vec(),
        };
        let (method, params) = call_request(&append, "op-21").unwrap();
        assert_eq!(method, MainMethod::VoiceAppend);
        assert_eq!(
            params,
            json!({ "uploadId": "upl_1", "seq": 0, "pcm": "aGVsbA==", "operationId": "op-21" })
        );
        assert!(append.mutating());
        let full = CallAction::VoiceAppend {
            upload_id: "upl_1".into(),
            seq: 3,
            pcm: vec![0u8; 65_536],
        };
        assert_eq!(
            call_request(&full, "op").unwrap().1["seq"],
            json!(3),
            "un trozo del tope entero se envía"
        );
        // Lo que no es PCM16 mono (vacío, impar o más de 64 KiB) no sale.
        for pcm in [
            Vec::new(),
            vec![0u8, 1, 2],
            vec![7u8; 65_537],
            vec![7u8; 65_538],
        ] {
            let bad = CallAction::VoiceAppend {
                upload_id: "upl_1".into(),
                seq: 0,
                pcm,
            };
            assert!(call_request(&bad, "op").is_err(), "trozo inválido");
        }
        assert!(call_request(
            &CallAction::VoiceAppend {
                upload_id: String::new(),
                seq: 0,
                pcm: b"hell".to_vec(),
            },
            "op"
        )
        .is_err());

        // Cerrar y tirar: sin audio, con su id.
        for (action, expected) in [
            (
                CallAction::VoiceEnd {
                    upload_id: "upl_1".into(),
                },
                MainMethod::VoiceEnd,
            ),
            (
                CallAction::VoiceCancel {
                    upload_id: "upl_1".into(),
                },
                MainMethod::VoiceCancel,
            ),
        ] {
            let (method, params) = call_request(&action, "op-22").unwrap();
            assert_eq!(method, expected);
            assert_eq!(
                params,
                json!({ "uploadId": "upl_1", "operationId": "op-22" })
            );
            assert!(action.mutating());
        }
        assert!(call_request(
            &CallAction::VoiceEnd {
                upload_id: String::new()
            },
            "op"
        )
        .is_err());
        // Los cuatro son de Dot (Desktop no graba notas) y solo de su perfil.
        for method in [
            MainMethod::VoiceBegin,
            MainMethod::VoiceAppend,
            MainMethod::VoiceEnd,
            MainMethod::VoiceCancel,
        ] {
            assert!(DOT_METHODS.contains(&method));
            assert!(!DESKTOP_METHODS.contains(&method));
        }
        // Transcribir la primera nota arranca el worker: no es una orden corta.
        assert!(Timings::default().voice_timeout >= Duration::from_secs(120));
    }

    #[test]
    fn una_rutina_que_no_cabe_o_no_dice_nada_no_se_envia() {
        let add = |name: &str, schedule: &str, prompt: &str, limits: Option<RoutineLimits>| {
            call_request(
                &CallAction::RoutinesAdd {
                    name: name.into(),
                    schedule: schedule.into(),
                    prompt: prompt.into(),
                    model: None,
                    enabled: None,
                    limits,
                },
                "op",
            )
        };
        assert!(add("ok", "30m", "hola", None).is_ok());
        assert!(add("  ", "30m", "hola", None).is_err());
        assert!(add(&"x".repeat(81), "30m", "hola", None).is_err());
        assert!(add("ok", "", "hola", None).is_err());
        assert!(add("ok", &"x".repeat(201), "hola", None).is_err());
        assert!(add("ok", "30m", " \n ", None).is_err());
        assert!(add("ok", "30m", &"x".repeat(8_001), None).is_err());
        for limits in [
            RoutineLimits {
                max_iterations: Some(0),
                timeout_minutes: None,
            },
            RoutineLimits {
                max_iterations: Some(201),
                timeout_minutes: None,
            },
            RoutineLimits {
                max_iterations: None,
                timeout_minutes: Some(1_441),
            },
        ] {
            assert!(add("ok", "30m", "hola", Some(limits)).is_err());
        }
        // Un parche vacío o contradictorio tampoco sale.
        for patch in [
            RoutinePatch::default(),
            RoutinePatch {
                model: Some("m".into()),
                clear_model: true,
                ..RoutinePatch::default()
            },
        ] {
            let update = CallAction::RoutinesUpdate {
                routine_id: "rt".into(),
                patch,
            };
            assert!(call_request(&update, "op").is_err());
        }
        let bad_id = CallAction::RoutinesRun {
            routine_id: String::new(),
        };
        assert!(call_request(&bad_id, "op").is_err());
    }

    #[test]
    fn las_imagenes_viajan_solo_si_hay_y_caben() {
        let start = |images: Vec<String>| CallAction::StartRun {
            session_id: "ses_1".into(),
            input: "mira".into(),
            images,
            plan: false,
        };
        let (_, params) = call_request(&start(vec![]), "op").unwrap();
        assert!(params.get("images").is_none());
        let (_, params) = call_request(&start(vec!["/a/b.png".into()]), "op").unwrap();
        assert_eq!(params["images"], json!(["/a/b.png"]));
        assert!(call_request(&start(vec!["a.png".into(); 6]), "op").is_err());
        assert!(call_request(&start(vec!["x".repeat(MAX_PATH_CHARS + 1)]), "op").is_err());
        let steer = |images: Vec<String>| ControlAction::Steer {
            session_id: "ses_1".into(),
            text: "mira".into(),
            images,
        };
        let (_, params) = control_request(&steer(vec![])).unwrap();
        assert!(params.get("images").is_none());
        let (_, params) = control_request(&steer(vec!["a.png".into()])).unwrap();
        assert_eq!(params["images"], json!(["a.png"]));
        assert!(control_request(&steer(vec!["a.png".into(); 6])).is_err());
    }

    #[test]
    fn una_llamada_que_no_cabe_no_se_envia_ni_se_recorta() {
        let bad = [
            CallAction::StartRun {
                session_id: String::new(),
                input: "hola".into(),
                images: Vec::new(),
                plan: false,
            },
            CallAction::StartRun {
                session_id: "ses".into(),
                input: "   ".into(),
                images: Vec::new(),
                plan: false,
            },
            CallAction::StartRun {
                session_id: "ses".into(),
                input: "x".repeat(MAX_INPUT_CHARS + 1),
                images: Vec::new(),
                plan: false,
            },
            CallAction::OpenSession {
                cwd: Some("x".repeat(MAX_PATH_CHARS + 1)),
                agent: None,
                provider: None,
                model: None,
            },
            CallAction::OpenSession {
                cwd: None,
                agent: Some("x".repeat(MAX_NAME_CHARS + 1)),
                provider: None,
                model: None,
            },
            CallAction::ListSkills {
                agent: None,
                cwd: Some("x".repeat(MAX_PATH_CHARS + 1)),
            },
            CallAction::ListSkills {
                agent: Some("x".repeat(MAX_NAME_CHARS + 1)),
                cwd: None,
            },
        ];
        for action in bad {
            assert_eq!(
                call_request(&action, "op").unwrap_err().kind,
                CommandErrorKind::Invalid,
                "{}",
                action.name()
            );
        }
    }

    #[test]
    fn argumentos_que_no_valen_no_se_envian() {
        let bad = [
            ControlAction::Pause {
                session_id: String::new(),
                run_id: None,
            },
            ControlAction::Resume {
                session_id: "x".repeat(MAX_ID_CHARS + 1),
                run_id: None,
            },
            ControlAction::Cancel {
                session_id: "ses".into(),
                run_id: Some(String::new()),
            },
            ControlAction::Steer {
                session_id: "ses".into(),
                text: "x".repeat(MAX_INPUT_CHARS + 1),
                images: Vec::new(),
            },
        ];
        for action in bad {
            assert_eq!(
                control_request(&action).unwrap_err().kind,
                CommandErrorKind::Invalid,
                "{action:?}"
            );
        }
    }
}
