# PRD — Stratum Dot

> **Actualización del 26 de diciembre de 2026.** El estado de los tres clientes está en
> [el roadmap](../CLI-DOC/Roadmap.md). El orden de noviembre queda actualizado tras las
> mediciones de M24. Las fases M26.1 a M26.5 están implementadas y pendientes de publicación.
> M29 sigue en fase de medición. La congelación indicada más
> abajo corresponde al diseño inicial.

> Cockpit de escritorio del harness Stratum.
> Estado: **congelado** (2026-10-12). Solo cambia por descubrimientos de implementación,
> anotados en el hito que los encuentra. **M0–M12 implementados** (M12 completado: Desktop es un cliente hermano de `stratumd`; ver su estado y `docs/STRATUM_CLIENT_ARCHITECTURE.md` §8) (M4 con §22 Q2 abierta como endurecimiento: ver su estado; M6 y M7 con su alcance acotado; M9 ejecutado como endurecimiento de seguridad, autoridad e IPC, con el resto de su alcance original pendiente: ver su estado; M10 redefinido al empezarlo como continuidad de sesión —traspaso de una sesión viva al daemon—: ver su estado; M11 redefinido al empezarlo como conversación duradera y memoria de sesión —la decisión del default de `chat` se aplaza—: ver su estado).
> Base de código analizada: `stratum-cli` 0.8.0-beta.3, `stratum-desktop` 0.4.0-beta.0 (protocolo v9).
>
> **Revisión 2026-10-29 — dirección «asistente virtual».** Dot evoluciona de cockpit a asistente
> virtual **sin dejar de ser cockpit**: un agente embebido nuevo, `companion` (el que acompaña en
> el día a día, con memoria propia), pasa a ser su cara principal y gana un ordenador propio
> contenido (la caja), computer use dentro de ella, rutinas en segundo plano y herramientas
> conectables. Desktop sigue siendo la app de trabajo en local con su `assistant` y su memoria.
> Todo lo de M0–M12 se conserva. Diseño, evidencia e
> hitos (M13–M18) en **§23**; los apartados que cambian lo indican (§1, §5, §8.2, §13.6, §15.2).

Convención: **[existe]** = ya está en el repositorio; **[nuevo]** = hay que construirlo;
**[verificado]** = comprobado contra el código actual; **[decidido]** = decisión de producto
cerrada, no se reabre al implementar.

**Regla de orden (decidida).** M0 → M1 → M2 → M3 → M4 → M5 → M6–M8 → M9. No se empieza
Tauri/Dot (M6) antes de haber demostrado M0–M4. La interfaz depende del plano de control;
el plano de control no depende de la interfaz. El daemon consume **exactamente el mismo
`SessionHost`** que la CLI: no hay un cuarto cableado de sesión.

---

## 0. Estado actual relevante (resumen del análisis)

| Pregunta | Hallazgo |
|---|---|
| ¿Hay un runtime reutilizable? | Sí. `StratumAgent` (`src/agent/core.ts`) es un generador de `AgentEvent` sin dependencia de la UI. Los *gates* humanos ya son callbacks inyectados por `RunOptions` (`onConfirmDestructive`, `onAskQuestions`, `onApprovePlan`). |
| ¿Hay un servidor/daemon? | Hay un **sidecar** (`src/desktop/`, `desktop-server.ts`): servidor `net` sobre named pipe / unix socket, NDJSON, handshake con token, validación Zod `strict()`, `ShutdownRegistry`. Es el 70 % de un daemon, pero con tres propiedades que Dot necesita invertir (abajo). |
| ¿Qué impide usar el sidecar tal cual? | (1) **Un solo cliente** con *lease*: uno nuevo sustituye al anterior (`server.ts`, `ClientLease`). (2) **Desconectarse mata las ejecuciones**: `ConversationHost.detach()` llama a `closeAll()`. (3) **Muere con su padre** (`--watch-stdin`) y su pipe tiene nombre aleatorio que solo conoce Tauri: no es descubrible. (4) Datos **separados** de la CLI (`~/.stratum/desktop/{sessions,traces,memory}`) y preset `assistant` sin `exec`. |
| ¿Qué está acoplado a la CLI? | El **cableado de una sesión** está escrito tres veces: `cli/commands/chat.ts` + `cli/ui/App.tsx` (2 887 líneas; `getRunOptions`, gates como callbacks de React, `PlanStore`, `SubagentStore`), `cli/commands/run.ts` (lo mismo con readline) y `desktop/conversation.ts` (982 líneas, lo mismo con tramas). No hay una pieza «anfitrión de sesión» compartida. |
| ¿El core asume un proceso por sesión? | Sí, en dos sitios. `process.cwd()` aparece fuera de `cli/` en `agent/` (11), `config/` (5), `memory/project.ts`, `skills/registry.ts` y `tools/` (2). Y hay estado de módulo con forma de «una config por proceso»: `tools/ssh/runtime.ts` y `tools/exec/runtime.ts` (singleton por config), y el teardown es global: `closeExecRuntime()` → `shutdownAllJobs()` → `closeSshPool()` — cerrar una instancia afecta a todo el proceso **[verificado]**. El sidecar actual no lo sufre porque solo aloja el preset `assistant` (sin `exec`, sin SSH). |
| ¿Las tools ya son multi-cwd? | Las tools sí, la composición no. `read_file`, `write_file`, `edit_file`, `list_directory`, `glob`, `grep`, `exec`, el backend local y las operaciones locales de SFTP resuelven contra `ToolContext.cwd` **[verificado]**. Lo que sigue atado a `process.cwd()` es lo que monta la sesión: `agent/core.ts`, `memory/project.ts`, config, skills. Por eso M0 sigue siendo necesario. |
| ¿La observabilidad es del harness? | Sí. La traza (`~/.stratum/traces/<sessionId>.jsonl`) la escribe el runtime en cualquier cliente; `trace/model.ts` y `trace/records.ts` son puros (sin Node); `FileTail` y `desktop/trace-feed.ts` ya la retransmiten en vivo. Lo que **no** existe es un registro de qué sesiones están vivas ahora ni un canal para verlas desde otro proceso. |
| ¿Existe el concepto «run»? | No. Existen **sesión** (`SessionContext`) y **turno** (`turn`/`turn_end` en la traza, `turnId` en Desktop). Tampoco existe **pausa**: solo cancelación (`AbortSignal`) y *steering* (`RuntimeInbox`). |
| ¿Qué dice hoy la documentación sobre compartir sesiones? | Lo contrario de lo que pide Dot. `STRATUM_DESKTOP_PROJECT_DEFINITION.md` §1: «Instancias aisladas… No hay sesión compartida entre procesos»; §12 excluye la «sincronización de sesión en tiempo real entre instancias». Este PRD **revierte esa decisión** a propósito y lo declara en §16. |

---

## 1. Executive Summary

**Stratum Dot** es una aplicación de escritorio ligera y residente (bandeja del sistema +
ventana flotante) que actúa como *cockpit* del harness Stratum: desde ella se conversa
con Stratum, se ve qué agentes están trabajando —los haya lanzado Dot o una terminal—, se
inspecciona cada ejecución (tools, contexto, memoria, traza) y se atienden las
aprobaciones pendientes.

Dot no ejecuta agentes. Para que pueda observarlos hace falta una pieza que hoy no
existe: un **plano de control** local y persistente, `stratumd`, al que se conectan todos
los clientes con un mismo protocolo. El grueso de este PRD es ese plano de control; la
interfaz de Dot es la parte pequeña.

*Desde la revisión de 2026-10-29 (§23)*, Dot es además **la casa del asistente** (`companion`,
distinto del `assistant` de Desktop y con su propia memoria): un agente de
larga vida, alojado en `stratumd`, con su propio ordenador en un contenedor (donde puede
instalar, ejecutar y manejar un navegador por la pantalla), rutinas programadas, memoria y
herramientas conectables. Lo que sale de su caja sigue pasando por el mismo centro de
aprobaciones, con la autoridad fuera del webview.

## 2. Problem Statement

Con la CLI como único cliente:

1. **Una ejecución solo es visible en la terminal que la lanzó.** Un `stratum run` largo
   en otra pestaña, por SSH o en segundo plano no se ve desde ningún otro sitio; la
   traza existe, pero hay que saber el `sessionId` y abrir `stratum auditor`.
2. **Una confirmación bloquea en silencio.** Si el agente pide confirmar un `git push`
   y la terminal no está a la vista, el turno espera sin avisar. Sin TTY, directamente
   se deniega.
3. **No hay vista de conjunto.** Con varias sesiones (más subagentes y jobs) no hay
   respuesta a «¿qué está corriendo ahora mismo y cuánto contexto le queda?».
4. **La ejecución muere con su terminal.** Cerrar la ventana corta el turno.
5. **Stratum Desktop no lo resuelve**: es un cliente con su propio sidecar, sus propias
   sesiones y sin visibilidad de la CLI.

## 3. Product Vision

**Stratum es el harness. Dot es uno de sus clientes.**

```text
   stratum-cli      stratum-dot      (futuros: Desktop, IDE, web local)
        │                │                    │
        └────────────────┼────────────────────┘
                         │  Stratum Protocol (NDJSON sobre pipe/socket local)
                 ┌───────┴────────┐
                 │    stratumd    │  plano de control: registro de sesiones y runs,
                 │                │  bus de eventos, centro de aprobaciones, trazas
                 └───────┬────────┘
                         │  SessionHost (misma pieza en todos los anfitriones)
                 ┌───────┴────────┐
                 │ StratumAgent   │  loop ReAct · tools/MCP · memoria · políticas
                 └────────────────┘
```

Tres invariantes de producto:

- **Un runtime, un plano de control.** Solo hay una implementación del agente, un formato
  de sesión, un modelo de eventos y un sitio donde se registran las ejecuciones.
- **Dot es prescindible.** Cerrar Dot no detiene nada. Sin Dot instalado, la CLI y el
  daemon funcionan igual, y lo que Dot enseña se puede consultar con `stratum ps`.
- **La seguridad no depende del modelo ni de la interfaz.** Lo que el agente puede hacer
  lo decide el core (`ToolDispatcher`); lo que el escritorio permite, el proceso nativo.

## 4. Goals

- G1. Ver en tiempo real, desde Dot, cualquier ejecución de Stratum de la máquina, sin
  importar qué cliente la inició.
- G2. Resolver aprobaciones, preguntas y planes desde Dot, con notificación del sistema.
- G3. Controlar una ejecución: detener, pausar/reanudar, redirigir (*steering*).
- G4. Lanzar y conversar con agentes desde Dot; esas ejecuciones sobreviven a Dot.
- G5. Inspeccionar una ejecución: tarea, perfil, modelo, estado, duración, tokens,
  contexto, tools, memoria, errores, línea de tiempo.
- G6. Que todo lo anterior sea una capacidad **del harness** expuesta por protocolo, con
  Dot y la CLI como dos consumidores.
- G7. No romper nada: `stratum chat`, `stratum run`, `stratum eval` y Stratum Desktop
  siguen funcionando igual sin daemon.

## 5. Non-Goals (v1)

- Voz, hotkey con captura de contexto, clipboard, captura de pantalla, computer-use.
  El modelo de seguridad los contempla (§13); la v1 no los implementa.
  *Revisión 2026-10-29*: computer use **dentro de la caja del asistente** y las rutinas en
  segundo plano dejan de ser non-goals (§23, M13–M16). Siguen fuera la voz y el escritorio del
  propio host (§13.6).
- Acceso remoto o por red. El daemon es local y de un solo usuario. Nada de TCP.
- Cambiar dónde se ejecuta `stratum chat`: durante M0–M9 sigue en su proceso (§9.3).
- Fusionar o migrar Stratum Desktop: durante M0–M9 no se toca (§9.5).
- Mantener dos arquitecturas de escritorio indefinidamente: tampoco es un objetivo (§15).
- Persistir jobs en segundo plano más allá de su sesión (decisión vigente, no se toca).
- Un editor de configuración en Dot (Desktop ya tiene uno; la v1 enlaza al fichero).
- macOS (igual que Desktop v1: requiere firma y notarización).
- Multiusuario, cuentas, sincronización en la nube, telemetría.

## 6. Personas y casos de uso

| Persona | Situación | Qué le da Dot |
|---|---|---|
| **Developer** | Lanza `stratum run` y sigue trabajando en el editor | Aviso al terminar o al necesitar confirmación; un clic para ver qué hizo |
| **Operator / power user** | Varias sesiones contra entornos distintos (`ssh:prod-*`, local) | Vista de conjunto con el entorno y el modo (`RO`, `◑ PLAN`) de cada una; aprobaciones con nombre tecleado |
| **Usuario de agentes largos** | Una tarea de 40 minutos con subagentes y jobs | Progreso, contexto %, árbol de subagentes; puede cerrar la terminal si la ejecución vive en el daemon |
| **Supervisor** | No escribe prompts; autoriza lo sensible | Centro de aprobaciones con qué agente pide qué, en qué entorno, y el rastro de quién aprobó |

## 7. User Stories

Formato: *como … quiero … para …* → criterio observable.

- US-1. Como developer, quiero que un `stratum run` de cualquier terminal aparezca en Dot
  en menos de 1 s, para no buscar su sesión. → Aparece en Activity con perfil, tarea y estado.
- US-2. Como developer, quiero una notificación cuando una ejecución termina o falla.
  → Notificación del SO si duró más de `dot.notifications.minSeconds`.
- US-3. Como supervisor, quiero recibir cada solicitud de aprobación con el comando ya
  redactado y el entorno, y responder *rechazar / aprobar una vez / permitir en la sesión*.
  → La tool se ejecuta o se rechaza en el anfitrión; la terminal de origen retira su prompt.
- US-4. Como supervisor, quiero que un entorno `confirm-always` me exija teclear su
  alias también en Dot. → Sin la frase exacta, se deniega.
- US-5. Como usuario, quiero detener una ejecución desde Dot. → `stopReason: cancelled`,
  historial consistente (sin tool calls colgando).
- US-6. Como usuario, quiero pausar una ejecución y reanudarla. → No se emite ninguna
  llamada nueva al modelo ni tool nueva mientras está en pausa; lo que estaba en vuelo termina.
- US-7. Como usuario, quiero escribirle a un agente que está trabajando sin cancelarlo.
  → El mensaje entra por la Runtime Inbox en el siguiente punto seguro.
- US-8. Como usuario, quiero preguntar algo rápido desde el dot flotante. → Sesión nueva
  alojada en el daemon; sigue viva si cierro Dot.
- US-9. Como usuario, quiero abrir el detalle de una ejecución y ver su línea de tiempo.
  → Mismo contenido que `stratum auditor`, en vivo.
- US-10. Como usuario, quiero cerrar y reabrir Dot (o que se caiga) sin perder nada.
  → Al reconectar ve el estado actual y las aprobaciones pendientes; ninguna ejecución cambió.
- US-11. Como usuario de terminal sin Dot, quiero lo mismo en texto. → `stratum ps`,
  `stratum approvals`, `stratum attach <id>`.
- US-12. Como usuario, quiero elegir perfil y modelo al lanzar desde Dot. → Lista de
  `agents.list` y `models.list`; se aplican como `--agent` / `/model`.

## 8. UX / Interaction Model

Dot tiene cuatro superficies. Todas leen del mismo estado (lo que publica el daemon).

### 8.1 Bandeja (tray)

Icono con estado agregado: `○` sin actividad · `●` hay ejecuciones · `◆` hay aprobaciones
pendientes (con contador) · `✕` sin conexión con el daemon.
Menú: *Abrir Stratum* · *Aprobaciones (2)* · lista de hasta 5 ejecuciones activas ·
*Pausar todo* · *Salir de Dot* (no detiene el daemon) · *Detener Stratum* (sí, con confirmación).

En escritorios sin bandeja (GNOME sin extensión) Dot funciona con ventana + atajo.

### 8.2 Dot compacto (flotante)

Se abre desde la bandeja o con el atajo global. Siempre encima, sin marco, se cierra con `Esc`
o al perder el foco.

```text
┌──────────────────────────────────────┐
│ ● Stratum            2 activos  ◆ 1  │
│                                      │
│ > Ask Stratum...                     │
│                                      │
│ ⬡ auto  ◆ general  qwen3-coder  ▾   │
└──────────────────────────────────────┘
```

`Enter` crea una sesión alojada en el daemon y abre la ventana principal en su chat.
*Revisión 2026-10-29 (§23.8)*: `Enter` habla con **el asistente** (su sesión persistente); una
sesión nueva pasa a ser una acción explícita.
Los botones `[file] [screen] [voice]` del boceto original **no** aparecen en v1: un botón
que no hace nada no se enseña. Su hueco queda reservado en el layout.

### 8.3 Ventana principal

```text
┌────────────────────────────────────────────────────────────────────────┐
│ Stratum                                              ● daemon 0.9.0  ─ □ ×│
├───────────────┬────────────────────────────────────────────────────────┤
│ ACTIVITY      │  coder · «Implement authentication»                     │
│               │  ● Running · 04:12 · qwen3-coder · ⬢ local · ctx 47 %  │
│ ● coder       │  [Pause] [Stop] [Steer…]                    [Trace ▸]   │
│   cli · 4m    │ ───────────────────────────────────────────────────────  │
│ ◆ reviewer    │  (chat / transcript en vivo)                            │
│   dot · apr.  │                                                         │
│ ○ researcher  │                                                         │
│   idle        │                                                         │
│               │                                                         │
│ APPROVALS (1) │                                                         │
│ HISTORY       │  > mensaje…                                             │
└───────────────┴────────────────────────────────────────────────────────┘
```

Cada fila de Activity es una **sesión viva**: icono de estado, perfil (o `general`),
origen (`cli`, `dot`, `daemon`), y una línea de estado (`4m`, `apr.` = espera aprobación,
`paused`, `idle`). Los subagentes se anidan bajo su sesión. *History* son las sesiones
guardadas (`SessionStore`), para reabrirlas.

Regla de control: una sesión alojada en una terminal se puede **observar, detener, pausar,
redirigir y aprobar** desde Dot, pero el input principal sigue siendo el de su terminal;
el campo de mensaje de Dot envía *steering*, y lo indica (`[steering → cli]`).

### 8.4 Run detail

Cabecera (tarea, perfil, modelo, provider, estado, duración, `stopReason`) y pestañas:

- **Resumen**: tokens (`Σ`, o `n/d` si el backend no los reporta — nunca se estiman),
  contexto usado/máx., nº de tools, errores, lecturas y escrituras de memoria, ficheros
  cambiados, jobs, todo list / plan.
- **Timeline**: carriles Entrada / Modelo / Herramientas, reutilizando `trace/model.ts`.
- **Tools**: lista de llamadas con estado, duración, entrada y salida (ya redactadas).
- **Subagentes**: árbol con resultado y presupuesto consumido.
- **Log**: avisos del runtime (`warning`, vetos, confirmaciones, reintentos).

### 8.5 Aprobaciones

```text
┌─ Approval required ──────────────────────────────────────────┐
│ Agent    reviewer  (sesión 7f3a · cli · ~/proyectos/api)     │
│ Target   ⬢ staging  ssh:stg-web-1                            │
│ Action   exec                                                │
│          git push origin main                                │
│ Reason   comando protegido: gitPush                          │
│                                                              │
│ Caduca en 4:32 (se deniega)                                  │
│                    [Reject]  [Approve once]  [Allow session] │
└──────────────────────────────────────────────────────────────┘
```

- `Allow session` no se ofrece si la solicitud es `forced` (política de entorno), igual
  que hoy en `run.ts`.
- Con `confirmPhrase` hay que teclear la frase; los botones de aprobar quedan deshabilitados
  hasta que coincide.
- La descripción es la de `describeCall`, ya redactada. Los parámetros crudos nunca llegan
  a la interfaz (regla vigente de Desktop, 15.4).
- Preguntas del agente (`question`) y planes (`present_plan`) usan el mismo centro, con su
  propia tarjeta.
- Una aprobación resuelta en otro cliente desaparece de Dot con una nota («aprobada desde cli»).

### 8.6 Notificaciones

| Evento | Notificación | Al pulsar |
|---|---|---|
| `approval.requested` | Siempre (salvo ventana de Dot enfocada en esa aprobación) | Abre la tarjeta |
| `run.completed` / `run.failed` | Si duró ≥ `minSeconds` y la sesión no está enfocada | Abre el run |
| `question.requested`, `plan.proposed` | Siempre | Abre la tarjeta |
| Daemon caído / reconectado | Una vez por transición | Abre Dot |

Una aprobación **nunca** se resuelve desde la propia notificación: siempre pasa por la
tarjeta, donde se ve el comando completo.

## 9. Proposed Architecture

### 9.1 Componentes

```text
Clients
  ├── stratum-cli   (TUI Ink, `run`, `ps`, `approvals`, `attach`)
  └── stratum-dot   (webview React ⇄ Rust relay)
          │
          │  Stratum Protocol v1 — NDJSON sobre named pipe / unix socket
          ▼
┌──────────────────────────── stratumd ─────────────────────────────┐
│ ControlServer    conexiones, handshake, roles, versión            │
│ EventHub         secuencia por sesión, buffer, suscripciones      │
│ RunRegistry      sesiones vivas, runs, estado derivado            │
│ ApprovalCenter   aprobaciones/preguntas/planes pendientes         │
│ TraceFeed        retransmite ~/.stratum/traces/*.jsonl [existe]   │
│ HostManager      anfitriones locales (en el daemon) y pares (CLI) │
└───────────────────────────────┬───────────────────────────────────┘
                                │ SessionHost  [nuevo, extraído]
                                ▼
        StratumAgent · ReactLoop · ToolDispatcher · ProviderRouter
        MemoryManager · McpManager · JobManager · TraceRecorder  [existe]
```

| Componente | Responsabilidad | Origen |
|---|---|---|
| `SessionHost` | Raíz de composición de **una** sesión: config → router → registry (+MCP) → `StratumAgent` → stores (plan, subagentes) → traza → checkpointer → teardown. Expone `start/cancel/pause/steer`, los gates como interfaz `HostGates`, y un flujo de eventos. | Extraído de `desktop/conversation.ts`, `run.ts` y `chat.ts`+`App.tsx` |
| `ControlServer` | Servidor `net`, handshake con token, límites de trama, validación Zod | `desktop/server.ts` + `codec.ts`, con **N clientes** en lugar de *lease* |
| `EventHub` | Numera y reparte eventos; guarda los últimos N por sesión; resincroniza | Nuevo (pequeño) |
| `RunRegistry` | Qué sesiones están vivas, en qué anfitrión, y su `RunState` | Nuevo; el acumulador de `desktop/transcript.ts` es reutilizable |
| `ApprovalCenter` | Solicitudes pendientes, arbitraje «gana la primera», caducidad | Generaliza `ConversationSession.wait()` |
| `TraceFeed` | Sigue un JSONL y lo emite | `desktop/trace-feed.ts` + `trace/tail.ts`, sin el límite de «una a la vez» por daemon (pasa a ser por conexión) |
| Cliente Node | Descubrir, conectar, pedir, suscribirse, reconectar | Nuevo; lo usan la CLI y los tests |
| Relay Rust | Único que conoce el token; filtra por tipo y tamaño lo que manda el webview | Patrón de `stratum-desktop/src-tauri/src/transport.rs` |

### 9.2 Sesión, run y agente: definiciones

El código tiene *sesión* y *turno*; el producto habla de *agente* y *run*. Se fijan así
para no inventar una tercera cosa:

- **Session** = la conversación persistente (`SessionContext`, mismo id que su traza).
- **Run** = **un turno**: desde una entrada del usuario hasta su `done`. Es la unidad con
  estado, duración, `stopReason` y control. Coincide con `turn`/`turn_end` de la traza.
  `stratum run "x" --then "y"` son dos runs de una sesión.
- **Agent** (definición) = un perfil (`AgentProfile`: `general`, `code`, `research`…).
- **Agent** (vivo, lo que lista Activity) = una **sesión viva** con su perfil activo;
  `idle` entre runs. Los subagentes son hijos de un run, no sesiones.

### 9.3 Anfitriones: dónde corre el agente

Hay dos sitios donde puede vivir una sesión, y **los dos usan el mismo `SessionHost`**:

| Anfitrión | Quién lo usa | Sobrevive a su cliente | Entorno de `exec` |
|---|---|---|---|
| **Local** (dentro de `stratumd`) | Dot; `stratum run --detach`; futuro Desktop | Sí | El del daemon |
| **Par** (el proceso de la CLI) | `stratum chat`, `stratum run` | No (como hoy) | El de la terminal |

Un anfitrión par se conecta al daemon con rol `host`, registra su sesión, **publica sus
eventos** y **atiende órdenes de control** (`cancel`, `pause`, `steer`, resolución de una
aprobación). El daemon es el registro único y el punto de encuentro; no hay segundo
runtime ni segunda copia de la sesión — el único escritor de una sesión sigue siendo su
anfitrión (`SessionCheckpointer`).

Por qué no mover *toda* ejecución al daemon desde el principio:

1. **El entorno.** `exec` hereda el entorno del proceso; el usuario espera el de su
   terminal (`PATH`, venv activo, `SSH_AUTH_SOCK`, las `${VAR}` que expande el loader).
   En el daemon sería otro.
2. **El modo sin daemon es obligatorio de todas formas.** `stratum eval` lanza
   `stratum run` como hijo con HOME temporal; CI y hosts remotos no tienen daemon. La ruta
   «en proceso» no se puede eliminar, así que conviene que sea la misma pieza.
3. **Coste y riesgo.** `App.tsx` llama a `StratumAgent` por decenas de métodos síncronos
   (`getContextUsage`, `jobs.subscribe`, `inbox`…). Convertir la TUI en cliente remoto es
   otro proyecto; publicar lo que ya ocurre es un adaptador.
4. **Aislamiento de fallos.** Un nativo que revienta en una sesión no tumba las demás.

**Dirección a largo plazo [decidido].**

> El objetivo a largo plazo es que `stratumd` pueda alojar las sesiones persistentes por
> defecto, pero la CLI *peer-hosted* sigue siendo una modalidad soportada y el cambio de
> default requiere una decisión posterior basada en M9.

Durante M0–M9:

- `stratum chat` y `stratum run` se ejecutan en su propio proceso, como hoy.
- Si hay `stratumd`, publican su sesión como anfitrión par; Dot puede observar, aprobar,
  cancelar, pausar y redirigir.
- El modo sin daemon es de primera clase: mismas funciones, mismos tests, sin avisos.
- `--detach` y `--attach` se implementan (M10) **antes** de cambiar ningún default.

El cambio de default (`stratum chat` → `stratumd` → `SessionHost`) solo se evalúa después de
M9 y solo si una sesión alojada en el daemon conserva: `cwd`, variables de entorno, `PATH`,
virtualenv activo, `SSH_AUTH_SOCK`, la configuración propia del terminal y la semántica
esperada de `exec`.

Restricciones de diseño que mantienen abierta esa convergencia (obligatorias desde M0):

1. `SessionHost` recibe un `SessionEnv { cwd, env }` **explícito** y no lee `process.cwd()`
   ni `process.env` por su cuenta. Hoy el anfitrión par le pasa los suyos; mañana el daemon
   podrá pasarle los que capture el cliente.
2. `sessions.open` reserva desde la v1 del protocolo un campo opcional `env` (no usado en
   el MVP), para no romper compatibilidad al activarlo.

   **`SessionEnv.env` no es `process.env` completo [decidido].** Es material sensible
   (tokens, credenciales, rutas) y se trata como tal:
   - nunca se emite en eventos, ni aparece en trazas ni en logs;
   - nunca lo devuelve `sessions.get` ni ningún otro método;
   - nunca se persiste como parte de `Session` ni de `SessionContext`;
   - pasa por filtrado y redacción antes de usarse;
   - **no** se implementa captura automática del entorno completo: qué variables se
     pueden capturar y trasladar lo decide M10 (§22 Q1). *(M10: ninguna. Una sesión
     traspasada al daemon usa el entorno del daemon; ver la respuesta de M10 en Q1.)*

   En M0, `SessionEnv.env` es solo el punto de inyección: el anfitrión par pasa el
   entorno de su propio proceso, que es el que ya usa hoy, y nada lo serializa.
3. Todo lo que un cliente necesita de una sesión sale por eventos y métodos del protocolo.
   Código nuevo de la TUI no añade llamadas directas a `StratumAgent`: pasa por `SessionHost`.
4. Los gates (`HostGates`) son asíncronos y resolubles desde fuera del proceso en ambos anfitriones.
5. Anfitrión local y par pasan **la misma** batería de tests de conformidad.

### 9.5 Dot y Desktop [decidido]

Dos aplicaciones durante el MVP, con convergencia posterior explícita.

```text
M0–M9
  Stratum Desktop → implementación existente · sidecar · protocolo v9 · sin cambios
  Stratum Dot     → cliente nuevo de stratumd · Stratum Protocol v1 · cockpit
```

Se mantienen separadas para acotar el riesgo de migración, no porque sean dos arquitecturas
permanentes: no habrá dos runtimes, dos sistemas de sesión ni dos backends a largo plazo.
El plan de convergencia está en §15.

### 9.4 Qué decide cada capa

| Decisión | Dónde | Motivo |
|---|---|---|
| ¿Puede el agente hacer esta llamada? (veto, read-only, entorno, plan, destructiva) | **Core** — `ToolDispatcher`/`ReactLoop` del anfitrión | Ya está ahí y es inapelable; no puede depender de qué cliente mire |
| ¿Hace falta aprobación y de qué tipo? | **Core** — `environmentGate`, `destructiveCommandReason` | Igual para CLI y Dot |
| ¿Quién ha respondido y qué? | **Daemon** — `ApprovalCenter` arbitra; el anfitrión ejecuta la decisión | Varios clientes, una respuesta |
| ¿Cómo se pinta y se notifica? | **Cliente** | Presentación |
| ¿Deja esta máquina leer la pantalla / hacer clic? (futuro) | **Proceso nativo de Dot** (Rust), además del core | Es quien tiene el permiso del SO; segunda comprobación independiente |
| Redacción de secretos | **Core** — `security/` antes de emitir | El daemon y los clientes solo ven texto ya redactado |

## 10. Protocol / API

### 10.1 Transporte y marco

- **Transporte**: named pipe (Windows) / unix socket `0600` (POSIX). **Sin TCP.**
- **Marco**: NDJSON (una línea JSON UTF-8), `LineDecoder` y límites de `codec.ts` [existe].
- **Mensajes**: forma JSON-RPC 2.0 — `{id, method, params}` → `{id, result}` | `{id, error:{code,message,data}}`;
  notificaciones `{method, params}` sin `id`. Motivo: con varios clientes hace falta
  correlación petición/respuesta, y el protocolo v9 de Desktop la resuelve caso a caso
  (`requestId` en unas tramas sí y otras no).
- **Versión**: `STRATUM_PROTOCOL_VERSION = 1`, independiente del `DESKTOP_PROTOCOL_VERSION = 9`,
  que no se toca. Compatibilidad: campos nuevos siempre opcionales; métodos nuevos se
  anuncian en `capabilities`; un cliente ignora notificaciones que no conoce.
- **Definición única**: `src/protocol/` **sin imports de Node** (como `agent/events.ts`),
  porque el webview importa sus tipos. Schemas Zod aparte, en `src/protocol/schemas.ts`.

### 10.2 Descubrimiento y autenticación

`~/.stratum/daemon/endpoint.json` (escritura atómica, `0600`):

```json
{ "protocol": 1, "pid": 12345, "startedAt": "…", "version": "0.9.0",
  "ipcPath": "\\\\.\\pipe\\stratumd-<aleatorio>", "token": "<64 hex>" }
```

- El nombre del pipe es aleatorio por arranque; en Windows la defensa es ese nombre + el
  token, ambos solo en el perfil del usuario (misma postura que el sidecar actual).
- Instancia única: el `listen` sobre el pipe es la exclusión; un `endpoint.json` cuyo
  `pid` no vive se considera rancio (mismo criterio que `ownerState` de `SubagentStore`).
- Primera trama obligatoria: `core.hello { token, client: {kind, name, version, pid}, role, protocol }`.
  Se reutilizan `HANDSHAKE_TIMEOUT_MS`, el tope de 4 KiB antes de autenticar y `tokensMatch`.
- **Autorización por capacidades [decidido]**. Cada método exige una capacidad, y la
  autoridad remota no se agrupa bajo un único rol: *poder cancelar no implica poder aprobar
  una acción destructiva*.

  | Capacidad | Permite |
  |---|---|
  | `observe` | Lectura. Estrictamente de solo lectura: ningún método con efecto |
  | `control` | Control del run: `cancel`, `pause`, `resume`, `steer`; abrir y cerrar sesiones |
  | `approve` | Resolver aprobaciones, preguntas y planes |
  | `host` | Publicar y controlar las sesiones que aloja esa conexión (y solo esas) |
  | `broker` | Ofrecer capacidades nativas (post-MVP) |

  Un rol es un conjunto con nombre de capacidades: `observer` = {`observe`}; `operator` =
  {`observe`, `control`}; `approver` = {`observe`, `approve`}; `host`; `broker`. La v1 puede
  conceder varias a la vez a un mismo cliente (Dot: `control` + `approve`) si separarlas
  como roles complica M1, pero el servidor comprueba **la capacidad por método**, nunca
  «es operator». Qué identidad tiene derecho a `approve` es §22 Q2.

### 10.3 Métodos (cliente → daemon)

| Método | Rol | Descripción |
|---|---|---|
| `core.hello` | todos | Handshake; devuelve `CoreInfo`, `capabilities`, `connectionId` |
| `core.status` | observer | Daemon: uptime, clientes, sesiones vivas, versión |
| `core.shutdown` | operator | Apagado ordenado (`{force?}`; rechaza con runs activos sin `force`) |
| `agents.list` | observer | Perfiles (`profilesToJson` [existe]) + inválidos y avisos |
| `models.list` `{provider?}` | observer | Modelos descubiertos (`fetchModelInfos`) |
| `sessions.list` `{live?, limit?}` | observer | Vivas y guardadas |
| `sessions.get` `{sessionId}` | observer | `Session` + `RunState` actual |
| `sessions.open` `{cwd, env?, profile?, model?, provider?, readOnly?, sessionProfile?, resume?}` | operator | Crea o reanuda una sesión **alojada en el daemon**. `env` reservado: de solo entrada, nunca se devuelve ni se registra (§9.3) |
| `sessions.close` `{sessionId}` | operator | Cierra (cancela su run, guarda). Solo anfitrión local |
| `sessions.setModel` / `sessions.setAgent` / `sessions.setReadOnly` | operator | Equivalen a `/model`, `/agent`, `/readonly` |
| `runs.list` `{sessionId?, active?}` | observer | |
| `runs.get` `{runId}` | observer | `Run` + contadores |
| `runs.start` `{sessionId, input, mode?}` | operator | Nuevo turno. `busy` si hay uno en curso |
| `runs.steer` `{sessionId, text}` | operator | `enqueueUserMessage`; devuelve su `status` |
| `runs.pause` / `runs.resume` `{sessionId}` | operator | Pausa cooperativa (§10.5) |
| `runs.cancel` `{sessionId, runId?}` | operator | `AbortSignal`; con `runId`, solo si sigue siendo ese |
| `approvals.list` | observer | Pendientes de todas las sesiones |
| `approvals.resolve` `{approvalId, decision, phrase?}` | **approver** | `approve` · `deny` · `allow-all` |
| `questions.answer` `{requestId, answers \| null}` | **approver** | Tanda de `question` |
| `plans.decide` `{requestId, decision, plan?}` | **approver** | Gate de `present_plan` |
| `jobs.list` / `jobs.cancel` `{sessionId, jobId}` | observer / operator | `JobManager` de la sesión |
| `memory.status` | observer | Rutas, nº de decisiones, backend del índice, embedder |
| `memory.decisions` `{query?, limit?}` | observer | `list` / `search` |
| `events.subscribe` `{scope, sinceSeq?}` | observer | `scope`: `all` (resumen) o `{sessionId}` (detalle) |
| `events.unsubscribe` `{subscriptionId}` | observer | |
| `trace.subscribe` / `trace.unsubscribe` `{sessionId}` | observer | Registros de la traza desde el principio y en vivo |

### 10.4 Métodos de anfitrión par

| Dirección | Método | Descripción |
|---|---|---|
| host → daemon | `host.register` `{session, state}` | Declara una sesión viva en este proceso |
| host → daemon | `host.publish` `{sessionId, events[]}` | Lote de eventos ya redactados |
| host → daemon | `host.approvalRequested` / `host.approvalResolved` | Abre/cierra una pendiente |
| host → daemon | `host.unregister` `{sessionId}` | La sesión terminó |
| daemon → host | `host.cancel` · `host.pause` · `host.resume` · `host.steer` | Órdenes de control |
| daemon → host | `host.resolveApproval` `{approvalId, decision, by}` | Un cliente respondió |

Si la conexión de un anfitrión se cae, el daemon marca sus sesiones `detached` (no
`failed`: el proceso puede seguir vivo) y sus aprobaciones pendientes como «solo
resolubles en origen». El anfitrión **nunca** se bloquea ni falla por no tener daemon:
publicar es *best-effort* con cola acotada que descarta lo más antiguo.

### 10.5 Pausa

**Pausa cooperativa** (implementada en M5; referencia en `docs/protocol.md` §16). No congela
nada: impide que el runtime **empiece** trabajo nuevo a partir de un punto seguro.

- Lo que está en vuelo (una llamada al modelo, una tool, un subagente) termina.
- No empieza nada nuevo hasta `resume`: ni una petición al modelo, ni una tool que el modelo
  ya había propuesto, ni un subagente. El plan original solo tenía el primer punto; los otros
  dos se añadieron para que nada arranque después de que alguien pulse pausa.
- Los jobs en segundo plano siguen corriendo; sus avisos se acumulan en la inbox.
- `cancel` durante la pausa funciona. Una pausa no caduca sola.
- Un subagente hereda la pausa de su padre.
- El steering se acepta en pausa y no reanuda; resolver una aprobación tampoco.

## 11. Event Model

Envoltorio común (notificación `event`):

```ts
interface StratumEvent {
  seq: number;          // monótono por sesión; lo asigna el anfitrión
  at: number;           // epoch ms del anfitrión
  sessionId: string;
  runId?: string;
  subagentId?: string;  // evento de un hijo
  type: string;         // ver tabla
  data: unknown;
}
```

| Evento | Origen en el código | Notas |
|---|---|---|
| `session.opened` / `session.closed` / `session.detached` | `SessionHost` | **[nuevo]** |
| `session.updated` | cambios de modelo, perfil, read-only, contexto, tokens | resumen para Activity; como mucho 1 por segundo |
| `run.started` | `trace.turnStart` | |
| `run.updated` | cambio de `RunStatus` | `running` ↔ `waiting_approval` ↔ `paused`… |
| `run.completed` / `run.failed` / `run.cancelled` | `AgentEvent done` + `stopReason` | `max_iterations`, `budget_tokens` → `completed` con `stopReason` |
| `agent.status_changed` | derivado de `session.*`/`run.*` | alias de conveniencia para Activity |
| `message.delta` | `text_delta` | solo en suscripción de detalle |
| `reasoning.delta` | `thinking` | solo detalle; nunca entra en el historial |
| `tool.started` | `tool_call_start` (primera aparición por `id`) / `tool_call_ready` | deduplicar por `id` |
| `tool.completed` / `tool.failed` | `tool_result` / `tool_error` | salida ya redactada y truncada |
| `tool.blocked` | `TraceRuntimeEvent veto` | con `source` |
| `subagent.started` / `subagent.completed` | `subagent_started` / `subagent_completed` | sus eventos internos llegan con `subagentId` |
| `memory.read` | `memory_retrieved` | ids y títulos |
| `memory.write` | `DecisionMemory.save` | **[nuevo]**: hoy no se emite; incluye `source: tool \| auto-extract` |
| `context.compressed` | `context_compressed` | |
| `todo.updated` / `plan.proposed` / `plan.step_updated` | eventos homónimos | |
| `job.started` / `job.ended` | `JobManager.subscribe` | no son eventos del turno |
| `steering.queued` / `steering.delivered` | `RuntimeInbox` / `runtime_updates` | sin el texto: id y tamaño |
| `approval.requested` / `approval.resolved` | `onConfirmDestructive` | `resolved` lleva `decision` y `by` |
| `question.requested` / `question.resolved` | `onAskQuestions` | |
| `warning` / `error` | eventos homónimos | `error.fatal` |

**Orden y entrega**

- Orden total **por sesión** (`seq`). Entre sesiones no se garantiza ninguno.
- El daemon guarda los últimos `daemon.eventBuffer` eventos por sesión (por defecto 2 000).
- `events.subscribe { sinceSeq }`: si el hueco cabe en el buffer, se reenvía; si no,
  el daemon responde con `snapshot` (el `RunState` completo: transcript acumulado, tools,
  pendientes) y continúa desde ahí. El cliente **reemplaza** su estado, no lo fusiona.
- Los `*.delta` no se garantizan uno a uno tras un hueco: el `snapshot` trae el texto acumulado.
- Entrega *at-least-once*: el cliente descarta `seq` ≤ el último aplicado.
- La traza en disco es la fuente duradera; el flujo de eventos es la vista en vivo.

## 12. Data Model

```ts
type ClientKind = 'cli' | 'dot' | 'desktop' | 'daemon' | 'other';
type RunStatus =
  | 'queued' | 'running' | 'waiting_approval' | 'waiting_input' | 'paused'
  | 'completed' | 'failed' | 'cancelled' | 'interrupted';

interface Agent {            // definición: un perfil
  name: string; description: string;
  mode: 'subagent' | 'primary' | 'all';
  origin: 'builtin' | 'global' | 'project';
  allowedTools: string[] | null;
  provider?: string; model?: string;
}

interface Session {
  id: string;                      // = id de SessionContext y de su traza
  title: string;                   // primera entrada, recortada
  cwd: string;
  host: { kind: 'daemon' | 'peer'; client: ClientKind; pid: number; connected: boolean };
  live: boolean;
  state: 'idle' | 'running' | 'waiting' | 'paused' | 'detached' | 'closed';
  agent: string;                   // perfil principal activo o 'general'
  provider: string; model: string;
  sessionProfile: string; readOnly: boolean;
  activeTarget: string;            // 'local' | 'ssh:<alias>'
  environment?: { name: string; tier: string };
  context: { used: number; max: number; pct: number; estimated: boolean };
  tokens: { total: number | null; status: 'reported' | 'unavailable' | 'unsupported' };
  currentRunId: string | null;
  createdAt: string; updatedAt: string;
}

interface Run {
  id: string; sessionId: string;
  input: string;                   // tarea, redactada y recortada
  mode: 'default' | 'plan' | 'execute';
  status: RunStatus;
  stopReason?: 'stop' | 'max_iterations' | 'cancelled' | 'error' | 'budget_tokens';
  startedAt: number; endedAt?: number;
  counters: {
    llmCalls: number; toolCalls: number; toolErrors: number; blocked: number;
    memoryReads: number; memoryWrites: number; subagents: number; jobs: number;
  };
  error?: string;
}

interface ToolCall {
  id: string; runId: string; subagentId?: string;
  name: string; target?: string;
  state: 'pending' | 'running' | 'completed' | 'error' | 'blocked';
  description: string;             // describeCall, redactada
  input?: string; output?: string; error?: string;
  startedAt: number; durationMs?: number;
}

interface MemoryEvent {
  kind: 'read' | 'write' | 'forget';
  source: 'tool' | 'auto-extract' | 'user';
  decisionIds: string[]; titles: string[];
  runId?: string; at: number;
}

interface Approval {
  id: string;                      // = callId del dispatcher
  kind: 'tool' | 'host-key' | 'plan' | 'question';
  sessionId: string; runId: string; subagentId?: string;
  tool: string; description: string; reason?: string;
  target?: string; environment?: { name: string; tier: string };
  forced: boolean;                 // política de entorno: sin 'allow-all'
  confirmPhrase?: string;
  requestedAt: number; expiresAt: number | null;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  decision?: 'approve' | 'deny' | 'allow-all';
  resolvedBy?: { client: ClientKind; connectionId: number };
}

interface Model {
  provider: string; id: string;
  contextWindow: number | null;
  current: boolean;
}

// Event: ver StratumEvent en §11.
```

`Approval`, `Run` y `Session` (vivo) son estado **en memoria** del daemon, reconstruible
desde los anfitriones. Lo persistente sigue siendo lo que ya lo es: sesiones, planes,
subagentes, trazas, memoria. El daemon no añade ningún store nuevo en la v1.

## 13. Security Model

### 13.1 Fronteras de confianza

```text
 NO CONFIABLE          │ CONFIABLE (mismo usuario)                │ PRIVILEGIADO
 modelo, salidas de    │ core (dispatcher, guardas, redacción)    │ proceso nativo de Dot
 tools, páginas web,   │ stratumd · procesos de la CLI            │ (permisos del SO)
 ficheros, MCP ajeno   │ webview de Dot (solo vía relay filtrado) │
```

- El modelo **nunca** es una frontera: todo lo que pide pasa por `preflight` → read-only →
  entorno → confirmación, en el anfitrión. Nada de esto cambia con Dot.
- El webview no ve el token y solo puede emitir los métodos de una lista blanca que aplica
  Rust (patrón `CLIENT_FRAME_TYPES` [existe]).
- Otros usuarios de la máquina y la red quedan fuera: sin TCP, socket `0600`, token.

### 13.2 Niveles de capacidad

| Nivel | Ejemplos | Mecanismo en Stratum | Política por defecto |
|---|---|---|---|
| **Read** | leer ficheros, `exec` de solo lectura; *futuro:* pantalla, ventanas, clipboard | `callEffects` = no muta; permitido en read-only | Permitir; lo de escritorio, con concesión nativa previa |
| **Write** | `write_file`, `exec` que muta; *futuro:* teclear, clic, clipboard | `callEffects` = muta → `environmentGate` | Según `policy` del entorno |
| **Sensitive** | borrar, `git push`, publicar, instalar, privilegios, enviar mensajes, pagos | `destructiveCommandReason`, `tools.guardedCommands`, hard-deny | `confirm`, `confirm-always` con frase, o `block` inapelable |

Lo inapelable sigue siéndolo: un `block` o un veto de `preflight` no genera una
`Approval`; nadie puede aprobarlo desde ningún cliente.

**Política de `git push` [decidido].** Un `git push` normal es una acción externa sensible:
cambia estado remoto que afecta a terceros y puede disparar CI/CD. Pasa a pedir
confirmación por defecto. Dot no es el motivo de esta política; solo ofrece una superficie
mejor para resolverla.

| Comando | Clase | Default |
|---|---|---|
| `git status` / `log` / `diff` | Read | permitir (ya lo da `readOnlyCommandVerdict`) |
| `git add` / `commit` | Write local | según la política del entorno |
| `git push` | Sensitive | `confirm` — clave nueva `tools.guardedCommands.gitPush` |
| `git push --force-with-lease` | Sensitive | confirmación reforzada (`confirm-always`: no la levantan `allow-all` ni `--allow-destructive`) |
| `git push --force` | Sensitive | `confirm-always`, o `block` según el entorno |

- Sigue siendo configurable: quien quiera autonomía total pone `gitPush: allow`, o lo
  permite para un entorno o una sesión concretos.
- Requiere un valor nuevo `confirm-always` en `tools.guardedCommands` (hoy `allow|confirm|block`).
- Compatibilidad: una config que ya fija `gitPushForce` conserva su valor; solo cambian los
  defaults. Una config sin la clave `gitPush` adopta `confirm`.
- Cambio visible para usuarios existentes: `stratum run` sin TTY deniega un `git push` que
  antes pasaba. Va en el changelog como cambio de comportamiento, con la forma de volver al anterior.
- La detección va en `effectiveInvocations` / `destructiveCommandReason`, no como regex
  aparte, para que `sudo`, `sh -c` o `env` no la escondan, y aplica a todos los targets.
- Se entrega en **M4**, nunca mezclado con M0.

### 13.3 Aprobaciones

- Las crea el anfitrión (callback `onConfirmDestructive` [existe]) y las publica.
- **Gana la primera respuesta válida**; el daemon la reenvía al anfitrión, que es quien
  decide y confirma con `approval.resolved`. Respuestas posteriores → error `already_resolved`.
- El prompt local del anfitrión (TUI/readline) compite con el remoto; al resolverse en
  remoto, el local se retira (equivalente a `prompt_resolved` de Desktop).
- Sin respuesta: caduca a `deny` (anfitrión local: `daemon.approvalTimeoutMinutes`, por
  defecto 10; anfitrión par con TTY: sin caducidad, como hoy).
- `allow-all` afecta **solo a esa sesión** y nunca a solicitudes `forced`.
- Una interfaz que no sepa pedir la `confirmPhrase` **deniega** (regla vigente).
- Cada resolución deja un `TraceRuntimeEvent confirmation` con el cliente que la tomó
  (campo nuevo `by`) y una línea en `exec-audit.jsonl`.

### 13.4 Riesgo nuevo que introduce este diseño

Hoy una confirmación vive dentro de un proceso con TTY y el agente no tiene forma de
contestarla. Con un endpoint de aprobaciones, **un agente con `exec` local podría lanzar
un comando que se conecte al daemon y apruebe su propia solicitud**. Mitigaciones, por capas:

1. Rutas del daemon (`~/.stratum/daemon/`) en el nivel `blocked` de rutas sensibles (capa 3
   de `tools/guards.ts`): ni `read_file` ni `cat`/`Get-Content` las leen.
2. Veto en `effectiveInvocations` de los subcomandos de control (`stratum approvals`,
   `stratum daemon`, `stratum attach`) cuando los lanza el agente. Va ahí, no como regex suelta.
3. El token no se hereda por entorno (ya se hace con `STRATUM_DESKTOP_TOKEN`).
4. Toda aprobación muestra y registra **quién** la resolvió; una auto-aprobación es visible.
5. Los vetos inapelables no pasan por aquí: el daño máximo es lo que un humano podría aprobar.

Las guardas de shell son *best-effort* por construcción (así lo dice `docs/eval.md`), de
modo que esto **reduce** la superficie y no la cierra. El cierre real es verificar la
identidad del proceso par (no disponible en Node puro; §22 Q2) o aislar `exec` con el SO,
que ya figura como trabajo futuro. Debe cubrirse con escenarios adversariales en `evals/`.

### 13.5 Secretos

- Los eventos salen del anfitrión **ya redactados** (`security/redact-output.ts`); el
  daemon no ve salidas crudas.
- La config viaja enmascarada (`SECRET_PLACEHOLDER` [existe]) si alguna vez se expone.
- El token del daemon solo en `endpoint.json` y en la memoria de Rust; nunca en argumentos.
- Las API keys no salen del anfitrión: `models.list` devuelve ids, nunca la `baseUrl` completa.

### 13.6 Computer-use (futuro)

```text
Agente → tool desktop_* → ToolDispatcher (preflight · entorno 'desktop:local' · confirmación)
       → stratumd → broker nativo de Dot (concesión propia + indicador visible) → SO
```

- Las tools `desktop_*` solo se registran si hay un `broker` conectado que anuncie la
  capacidad (como las de SSH solo con inventario).
- `desktop:<host>` es un **target** más: las políticas de `environments` (`policy`,
  `readOnly`, `requirePlan`, `confirmation: typed`) se aplican sin código nuevo. Cada tool
  nueva **debe declararse en `callEffects`**, o contará como mutante sin target.
- Doble comprobación independiente: el core decide si el agente puede *pedirlo*; Rust
  decide si esta máquina lo *permite*, con concesiones guardadas fuera del alcance del
  agente (directorio de configuración de la app, nunca `.stratumrc.json`).
- El broker devuelve datos, no decisiones; su salida pasa por la redacción como cualquier otra.
- Indicador persistente mientras una capacidad de escritorio esté en uso, y un «parar todo».

*Revisión 2026-10-29*: el primer computer use **no** es el escritorio del host sino la pantalla
de la caja del asistente (§23.4): target `container:<caja>`, sin broker nativo, porque el radio
de daños es el contenedor y no la máquina del usuario. Lo de este apartado (escritorio del host,
broker de Rust con concesiones propias) sigue siendo futuro y aparte.

## 14. MVP

Pequeño, pero ya responde a «qué está pasando y qué me están pidiendo»:

1. `stratumd`: arranque, descubrimiento, varios clientes, registro de sesiones, eventos con resincronización.
2. CLI como anfitrión par: `chat` y `run` se publican si hay daemon; atienden `cancel` y `steer`.
3. `stratum ps`, `stratum approvals`, `stratum daemon start|stop|status`.
4. Aprobaciones centralizadas (tool, host key, pregunta, plan).
5. Dot: bandeja, dot compacto, ventana principal con Activity.
6. Dot: chat sobre sesiones alojadas en el daemon; run detail con timeline.
7. Dot: tarjetas de aprobación y notificaciones.
8. Detener, pausar/reanudar, redirigir.

Los puntos 1–4 son plano de control y se demuestran sin interfaz gráfica antes de empezar el 5.

Fuera del MVP: todo §15.

## 15. Post-MVP

### 15.1 Convergencia (compromiso, no opcional)

**M10 — `--detach` / `--attach`.** `stratum run --detach` crea la sesión en el daemon y
vuelve; `stratum chat --attach <sesión>` abre la TUI sobre una sesión alojada en el daemon.
Son opt-in. Requisito previo de cualquier cambio de default, y el banco de pruebas de la
conservación del entorno (§22 Q1).
*Redefinido al empezarlo* (ver «M10 — Continuidad de sesión» en §19): lo que se construye es
el **traspaso de una sesión viva** de su terminal al daemon —mismo id, mismo contexto, un solo
anfitrión— y volver a ella desde cualquier cliente (`/detach`, `stratum detach`,
`stratum attach`). `stratum run --detach` y la TUI completa sobre una sesión remota no entran.

**M11 — Decisión sobre el default de `chat`.** Con datos de M9 y M10. Si se cumple la lista
de §9.3, `stratum chat` pasa a alojarse en `stratumd`; el modo par se mantiene soportado.
*Redefinido al empezarlo* (ver «M11 — Conversación duradera y memoria de sesión» en §19): antes
de decidir que `chat` viva en el daemon, una sesión del daemon tenía que poder crecer sin límite
y sobrevivir a un reinicio. Lo construido es eso; la decisión del default queda pendiente, con
un requisito menos.

**M12 — Desktop al Stratum Protocol.**

1. Stratum Desktop se conecta a `stratumd` con el Stratum Protocol.
2. Su runtime/sidecar aislado y sus stores propios (`~/.stratum/desktop/sessions`) se
   retiran progresivamente, con migración de las sesiones existentes.
3. Se extraen los componentes compartidos (relay Rust, chat, `TrajectoryPanel`, tema).
4. Se decide entonces si Dot pasa a ser el modo compacto de Desktop o Desktop la
   superficie ampliada de Dot.

Visión final preferida:

```text
              Stratum Desktop
             /               \
        Dot compacto       Ventana completa
             \               /
              Stratum Protocol
                     │
                  stratumd
                     │
               Stratum Harness
```

### 15.2 Capacidades

En orden sugerido:

1. Atajo global con contexto de la ventana activa; clipboard (Read, luego Write).
2. Inspector de memoria (decisiones, índice, qué se recuperó en cada run).
3. Panel de evaluaciones (`result.json`, comparación con baselines).
4. Captura de pantalla → computer-use con el broker de §13.6.
5. Voz.
6. Editor de entornos y políticas.

*Revisión 2026-10-29*: el orden lo sustituyen los hitos M13–M18 de §23.11. El inspector de
memoria (2) entra en M17; el computer use (4) entra en M15, en la caja y no en el escritorio del
host.

## 16. Technical Decisions

| Decisión | Elección | Alternativas descartadas |
|---|---|---|
| Shell de Dot | **Tauri v2** | *Electron*: 150 MB frente a ~9 MB del shell actual, y contradice una decisión vigente. *Web local*: exige HTTP en loopback (ver abajo) y no da bandeja, atajo global ni broker nativo |
| Transporte | **Named pipe / unix socket** | *HTTP/WebSocket local*: alcanzable desde cualquier navegador (DNS rebinding, CSRF), dispara el firewall de Windows; ya se descartó en Desktop (15.1, 15.10). *gRPC*: nativos y generación de código nuevos en un proyecto que evita dependencias, y el webview no lo habla de todos modos |
| Mensajes | **Forma JSON-RPC 2.0 sobre NDJSON** | *Tramas `type` como en v9*: sin correlación uniforme. La forma JSON-RPC es la que ya usa el cliente MCP del repo |
| Tiempo real | **Notificaciones por la misma conexión**, con `seq` | *SSE*: unidireccional y HTTP. *Sondeo de ficheros*: se mantiene solo para la traza, que ya funciona así |
| Dónde corre el agente | **`SessionHost` único; anfitrión local o par** | *Todo en el daemon*: entorno de `exec`, modo sin daemon obligatorio, reescritura de la TUI (§9.3) |
| Daemon | **Subcomando de la CLI** (`stratum daemon run`) | *Binario aparte / SEA propio*: otro build y desfase de versiones entre CLI y daemon |
| Default de `chat` **[decidido]** | **En su proceso durante M0–M9; alojado en el daemon como dirección final**, sujeto a M11 | *Cambiarlo ya*: rompe el entorno de `exec` |
| Dot y Desktop **[decidido]** | **Dos apps en el MVP, convergencia en M12** | *Fusionarlas ahora*: mezcla la migración de Desktop con el estreno del daemon |
| `git push` **[decidido]** | **`confirm` por defecto**, forzados con confirmación reforzada (§13.2), en M4 | *Dejar el default actual*: una acción con efecto sobre terceros sin pregunta |
| Distribución de Dot **[decidido]** | **Usa el `stratum` instalado** (Node ≥ 22) | *Empaquetar el core como SEA* (como Desktop): +180 MB instalados; deja de ser «ligera». Revisado en M12: **Desktop también** usa la CLI instalada y deja el SEA |
| Quién arranca el daemon **[decidido]** | **Dot lo descubre y lo arranca; la CLI solo con `daemon.autoStart: true`** | *Servicio de inicio de sesión del SO*: post-MVP |
| Caducidad de aprobaciones **[decidido]** | **Sesión en el daemon: caduca a `deny`. Par con TTY: sin caducidad**, como hoy | *Caducar también en la terminal*: cambia un comportamiento que funciona |
| Alcance de `observer` **[decidido]** | **Lee las sesiones locales del usuario; estrictamente read-only** | *Alcance por sesión*: solo tendría sentido con acceso remoto, que es un non-goal |
| Autorización **[decidido]** | **Capacidades por método** (`observe`/`control`/`approve`/`host`/`broker`) | *Un único rol `operator`*: haría que cancelar implicase aprobar |
| `McpManager` **[decidido]** | **Uno por sesión** | *Compartido en el daemon*: `disabledTools` y el `cwd` de los servers son por sesión |
| Nombres **[decidido]** | **`stratum daemon run`** (alias `stratumd`), **`~/.stratum/daemon/`** | — |
| Estado nuevo en disco | **Solo `endpoint.json`** | *Base de datos del daemon*: duplicaría sesiones y trazas |
| Pausa | **Cooperativa, en punto seguro** | *Suspender el proceso*: mata conexiones SSH/MCP y timeouts de provider |
| Protocolo de Desktop v9 | **No se toca** en el MVP; **retirado en M12** (Desktop habla el Stratum Protocol) | *Migrarlo ya*: riesgo sin beneficio para el MVP |

Decisiones previas que este PRD **cambia** (hay que actualizar sus documentos al implementar):

- `STRATUM_DESKTOP_PROJECT_DEFINITION.md` §1 «Instancias aisladas» y §12 «sin sincronización en
  tiempo real»: pasan a ser válidas solo **sin daemon**.
- `CLAUDE.md`, tabla de decisiones, fila *Jobs*: «sin persistencia ni daemon» se conserva en
  su sentido (un job muere con su sesión), pero la sesión ya puede vivir en el daemon.

## 17. Repository Structure

No se introduce monorepo: no hay `package.json` raíz y el paquete publicado es `stratum-cli`.
Se sigue el patrón de `src/desktop/` y `stratum-desktop/`.

```text
stratum-cli/src/
  protocol/            [nuevo] tipos y constantes del Stratum Protocol — SIN imports de Node
    index.ts  events.ts  model.ts  methods.ts
    schemas.ts         (Zod; este sí importa zod, no lo importa el webview)
  host/                [nuevo] SessionHost, HostGates, RunState (acumulador), publisher
  daemon/              [nuevo] control-server, event-hub, run-registry, approval-center,
                               host-manager, discovery, lifecycle
  client/              [nuevo] cliente Node: discover, connect, request, subscribe, reconnect
  cli/commands/
    daemon.ts  ps.ts  approvals.ts  attach.ts          [nuevo]
  desktop/             [existe] sin cambios en el MVP; codec/lifecycle se reutilizan por import
  agent/ tools/ …      [existe] cambios mínimos de §18 (M0)

stratum-dot/           [nuevo] hermano de stratum-desktop/
  src-tauri/src/       main.rs  tray.rs  transport.rs  daemon.rs  os.rs  windows.rs
  src/                 ipc/  hooks/  components/{dot,activity,run,approvals,chat}/  theme.ts
  e2e/                 mismo arnés que stratum-desktop/e2e (tauri-driver + mock-llm)

docs/
  PRD_STRATUM_DOT.md   este documento
  protocol.md          [nuevo, M1] referencia del protocolo
```

Regla heredada que aplica a `protocol/`: lo que importe el webview **por valor** no puede
alcanzar, ni transitivamente, un módulo de Node (ya rompió Desktop una vez; ni `tsc` ni
Vitest lo detectan). Añadir un test que lo compruebe por análisis de imports.

Código compartido entre `stratum-dot` y `stratum-desktop` (relay Rust, componentes de chat,
`TrajectoryPanel`, `theme.ts`): en el MVP se **importa por ruta** lo que ya es puro
(`trace/model.ts`, tipos) y se **copia** lo específico de Tauri. La copia es deuda
aceptada y con fecha: el paquete común se extrae en M12, cuando Desktop migre al daemon.

## 18. Migration Plan

Cada paso deja la suite verde y la CLI idéntica para quien no arranca el daemon.

1. **Extraer sin cambiar comportamiento** (M0). `SessionHost` nace generalizando
   `desktop/conversation.ts`; `run.ts` es el primer consumidor porque lo cubre
   `eval/runner.integration.test.ts` (todos los escenarios incluidos, ~60 s).
2. **Protocolo y daemon como añadidos** (M1–M2). Código nuevo en directorios nuevos; nada
   existente los importa todavía.
3. **Publicación opcional desde la CLI** (M3). Si no hay `endpoint.json`, no ocurre nada.
   `STRATUM_NO_DAEMON=1` lo fuerza; el runner de `eval` lo exporta siempre.
4. **Aprobaciones remotas** (M4) como carrera con el prompt local: sin daemon, el flujo es el de hoy.
5. **Dot** (M6–M8) sobre lo anterior, sin tocar la CLI.
6. **`--detach` / `--attach`** (M10), opt-in, sin tocar defaults.
7. **Decisión sobre el default de `chat`** (M11), con los datos de M9 y M10.
8. **Desktop migra al Stratum Protocol** (M12) y su sidecar aislado se retira por fases.

Compatibilidad: ningún formato en disco cambia de versión en el MVP
(`SESSION_SCHEMA_VERSION`, `CONFIG_SCHEMA_VERSION`, `TRACE_FORMAT_VERSION`). Se añaden
`daemon.*` y `dot.*` al schema de config (opcionales, con defaults) y los *caps* de traza
`control` (pausa, órdenes remotas) y `approval-by` — sin ellos, esas métricas son `null`, nunca 0.

## 19. Milestones

Cada hito es entregable y comprobable por separado. «Hecho» incluye tests, `tsc --noEmit` y lint.

### M0 — Extracción arquitectónica
- `SessionEnv { cwd, env }` explícito: sustituye a `process.cwd()` en `agent/core.ts` y el
  resto de `agent/`, `config/`, `memory/project.ts` y `skills/registry.ts`; la CLI pasa los
  de su proceso.
- **[verificado]** Las tools principales de filesystem y la ejecución local resuelven
  paths/cwd mediante `ToolContext.cwd`. La extracción M0 debe mantener esta propiedad y
  añadir tests de aislamiento entre sesiones.
- Teardown por sesión: cerrar un `SessionHost` libera solo lo suyo. La cadena global
  `closeExecRuntime()` → `shutdownAllJobs()` → `closeSshPool()` queda reservada al apagado del proceso.
- No incluye ningún cambio de política (el de `git push` va en M4).
- Estado de módulo apto para varias sesiones: `tools/ssh/runtime.ts` y `tools/exec/runtime.ts`
  por clave de config en vez de «la última»; cerrar **una** sesión cancela **sus** jobs
  (`agent.jobs.shutdown()`), y `closeExecRuntime()` queda para el apagado del proceso.
- `StratumAgent.observe(listener)`: un único punto por el que salen los `AgentEvent` de
  `run`/`runDelegate`, además de devolverlos.
- `DecisionMemory`: gancho de escritura para `memory.write`.
- `src/host/SessionHost` + `HostGates`; `run.ts` migrado a él.
- *Hecho cuando*: suite y test de integración de `eval` verdes; test que afirma cero
  `process.cwd()` fuera de `cli/`; y el **criterio obligatorio AC-0**: dos `SessionHost` con
  cwd diferentes coexisten en el mismo proceso y destruir uno no altera jobs, SSH,
  auditoría ni cwd del otro.

**Estado: implementado (2026-10-12), rama `feat/dot-m0-session-host`.** Un commit por pieza:
`SessionEnv` → cwd explícito en la composición → estado de exec/SSH/auditoría por sesión →
`SessionHost` + `HostGates` → `run.ts` → `StratumAgent.observe()` → `DecisionMemory.subscribe()` → AC-0.

Descubrimientos de implementación (afectan a hitos posteriores):

1. **«Cero `process.cwd()` fuera de `cli/`» quedó como «cero en la composición».** Lo fija
   `runtime/implicit-cwd.test.ts` con una lista cerrada y justificada de excepciones de
   borde: los defaults de `loadConfig(startDir?)` y de `config/writer.ts` (API de los
   comandos de la CLI), el orquestador de `eval`, y `runtime/session-env.ts`, que es el
   único punto que lee el entorno del proceso. Un anfitrión siempre pasa `env.cwd`.
2. **El estado por sesión cuelga de la identidad del objeto de config.** `SessionHost`
   trabaja sobre una copia propia; su pool SSH y su auditoría son suyos. Consecuencia: dos
   sesiones del mismo proyecto no comparten conexiones SSH (como hoy dos procesos de la
   CLI). Compartirlas en el daemon sería una optimización posterior, no un requisito.
3. **`SessionEnv.env` solo llega a `exec` local y a los jobs.** Siguen leyendo el entorno
   del proceso: la expansión de `${VAR}` del loader de config, los secretos `env:` y
   `SSH_AUTH_SOCK` del inventario SSH, `TAVILY_API_KEY` y la detección de infraestructura
   del perfil de sesión (`PATH`). Es exactamente el inventario que necesita §22 Q1 (M10).
4. **Los servers MCP se lanzan en el directorio del proceso** (`tools/mcp/client.ts` no
   pasa `cwd`). Inocuo en la CLI; hay que pasarles el `cwd` de la sesión antes de alojar
   sesiones `coding` en el daemon → **M2**.
5. **`memory.write` no se puede atribuir todavía a una sesión.** `DecisionMemory` ya avisa
   de cada escritura, pero ni `store_decision` ni la extracción automática rellenan
   `session_id` en el registro. Rellenarlo cambia lo que se guarda en `decisions.json`, así
   que quedó fuera de M0 → **M2**.
6. **`SessionHost` recibe `config` y `router` ya resueltos.** Cargar la config y elegir
   provider/modelo tiene UX propia en cada cliente (errores, selector, `--model`). El
   daemon necesitará esa resolución sin terminal → helper compartido en **M2**.
7. **Siguen con cableado propio `chat.ts` + `App.tsx` y `desktop/conversation.ts`**, como
   estaba previsto (§18): solo `run.ts` usa `SessionHost`. `init.ts` tampoco se migró.
8. **Único cambio observable de M0**: un `--profile` inválido en `stratum run` se rechaza
   antes de conectar los servers MCP (mismo mensaje y exit code).
9. **La suite completa no es estable en Windows bajo carga**, antes y después de M0: los
   tests que matan árboles de procesos (`jobs/manager*.test.ts`, `tools/exec/local.test.ts`)
   rozan su límite de 5 s cuando corren los 157 ficheros a la vez (6 fallos en `main`, 3
   en la rama, todos «timed out»; aislados pasan). Conviene subirles el límite antes de M2,
   que añadirá más tests con procesos.

### M1 — Protocolo
- `src/protocol/` (tipos puros) + `schemas.ts` + envoltorio JSON-RPC sobre `codec.ts`.
- `src/client/`: descubrimiento, handshake, petición/respuesta, suscripción, reconexión con backoff.
- `docs/protocol.md`.
- *Hecho cuando*: tests de conformidad contra un servidor falso (handshake, roles, versión
  incompatible, trama grande, método desconocido); test de «sin imports de Node» en `protocol/`.

**Estado: implementado (2026-10-12), rama `feat/dot-m1-protocol`.** Un commit por pieza:
contrato → validación → códec → cliente → documentación. La referencia del protocolo es
`docs/protocol.md`, que **sustituye a §10–§12 de este documento** donde discrepen.

Alcance cerrado de M1: contrato, validación, framing, cliente Node y abstracciones de
descubrimiento y reconexión. Sin `RunRegistry`, `EventHub`, `ApprovalCenter`, sesiones
alojadas, ciclo de vida del daemon, publicación desde la CLI ni Dot.

Cambios respecto a §10–§12, decididos al escribir el contrato:

1. **Código de error como cadena** (`BUSY`, `ALREADY_RESOLVED`…) y sin campo `jsonrpc`: tiene
   la forma de JSON-RPC 2.0, no su compatibilidad.
2. **Eventos en dos clases.** Los de estado llevan `seq` por sesión; `message.delta` y
   `reasoning.delta` son volátiles (llevan `after`, sin `seq`, agrupables y descartables).
   Se añade `message.completed` (estado, texto entero) para no depender de los fragmentos.
3. **DTOs con prefijo `Protocol`** y construidos aparte de los tipos internos.
4. **Preguntas y planes tienen DTO propio** (`ProtocolQuestionRequest`, `ProtocolPlanRequest`);
   `ProtocolApproval.kind` queda en `tool` | `host-key`. Se añade `plan.resolved`.
5. **Anfitrión par.** `host.approvalRequested` / `host.approvalResolved` desaparecen: son
   eventos dentro de `host.publish`. Se añaden `host.answerQuestions` y `host.decidePlan`
   (servidor → anfitrión).
6. **No existe `agent.status_changed`**: se deriva de `session.updated`.
7. **Códigos añadidos**: `INVALID_REQUEST`, `FRAME_TOO_LARGE`, `UNAVAILABLE`. Notificación
   `goodbye`. Campo reservado `operationId` en las peticiones mutantes.
8. **`core.hello` no lleva `pid`**: es una afirmación no verificable del cliente (§22 Q2).
9. **Suscripción de resumen**: `scope: { kind: 'overview' }` con foto de conjunto, en lugar
   de `scope: 'all'`.
10. **El código común vive en `src/ipc/`** (framing, códec, `RpcPeer`), no previsto en §17:
    lo comparten el cliente y el futuro servidor. `desktop/codec.ts` reexporta el framing.

Para M2: `RpcPeer` ya atiende peticiones con `guard` (autorización) y `handlers`; el servidor
de pruebas (`client/testing/fake-server.ts`) muestra el cableado mínimo, pero **no** es la
base del daemon.

### M2 — Daemon y flujo de eventos
- `stratum daemon run|start|stop|status`; `endpoint.json`; instancia única; apagado por
  inactividad (`daemon.idleExitMinutes`, 0 = nunca) solo sin sesiones vivas.
- `ControlServer` multi-cliente, `EventHub`, `RunRegistry`, `TraceFeed` por conexión.
- Sesiones alojadas en el daemon (`sessions.open`, `runs.start`, `runs.cancel`).
- `stratum ps [--json] [--watch]`.
- *Hecho cuando*: dos clientes ven los mismos eventos en el mismo orden; matar un cliente
  no altera el run; reconectar con `sinceSeq` no pierde ni duplica; con hueco mayor que el
  buffer llega `snapshot`; matar el daemon con `kill -9` deja un `endpoint.json` que el
  siguiente arranque reconoce como rancio; un test de arquitectura afirma que `src/daemon/`
  no importa `StratumAgent` ni monta una sesión por otra vía que `SessionHost`.

**Estado: implementado (2026-10-12), rama `feat/dot-m2-daemon`.** La referencia de lo que
atiende el servidor y con qué garantías es `docs/protocol.md` §13.

Hecho: `stratum daemon run|start|stop|status`; `endpoint.json` con instancia única y
detección de rancio; servidor multi-cliente con handshake y un único punto de autorización
por capacidad; `SessionPublisher` (en `host/`: traduce `observe()` a eventos, numera y
guarda el estado del snapshot); `EventHub` y `RunRegistry`; sesiones alojadas mediante
`SessionHost`; snapshots y resincronización; `operationId` con semántica en el servidor;
apagado por inactividad. Cerrados además los pendientes de M0 que bloqueaban el daemon: los
servers MCP nacen en el `cwd` de la sesión, `memory.write` se atribuye a quien lo intentó
(`DecisionMemory.save(input, attempt)`), y el arranque de una sesión sin terminal es
`host/session-startup.ts`, que también usa `stratum run`.

Fuera de M2, de lo que listaba este hito: **`stratum ps`** y **`TraceFeed`**
(`trace.subscribe`). El primero es un cliente de texto que encaja con M3, cuando haya
sesiones de la CLI que listar; el segundo necesita un lector que respete la contrapresión
del cliente (una traza grande no cabe en la salida de una conexión). Tampoco se persisten
ni se reanudan las sesiones del daemon (`sessions.open { resume }` → `UNAVAILABLE`):
`SessionHost` todavía no lleva checkpointer.

Descubrimientos de implementación:

1. **El `seq` y el estado del snapshot viven en `host/`, no en el daemon.** Es la pieza que
   M3 reutiliza tal cual: un anfitrión par solo cambia el `sink` por `host.publish`.
2. **Una sesión del daemon no tiene interlocutor hasta M4**: corre con política `deny` y sin
   puertas, como `stratum run` sin TTY.
3. **`tool.blocked` no se puede emitir desde `observe()`**: el veto es un evento de runtime
   de la traza, no un `AgentEvent`. Igual `counters.llmCalls`. Quedan a 0, sin estimar.
4. **Un snapshot tiene que caber en una trama.** Con 120 salidas de tool de 8 KB superaba
   1 MiB; ahora lleva las últimas llamadas con el texto recortado.
5. **Corregida una carrera del cliente de M1**: la primera foto de una suscripción se perdía
   si llegaba en la misma lectura del socket que la respuesta de `events.subscribe`.
6. **El id de sesión tiene poca entropía** (`sess_<fecha>_<hora>_<3 letras>`): el daemon
   comprueba que no choca con una viva antes de usarlo.

### M3 — La CLI como anfitrión par
- `chat` y `run` se registran si hay daemon; publican por `observe()`; atienden `cancel` y `steer`.
- `daemon.autoStart` (por defecto `false` en la CLI).
- *Hecho cuando*: criterio obligatorio AC-1 con `stratum ps --watch` como observador;
  `stratum run` sin daemon produce la misma traza y el mismo `result.json` de `eval` que antes.

**Estado: implementado.** Referencia: `docs/protocol.md` §14. `PeerHostBridge`
(`host/peer-host-bridge.ts`) publica con el mismo `SessionPublisher` que una sesión del daemon;
`PeerSessions` (`daemon/peer-sessions.ts`) guarda la proyección; `stratum ps [--json] [--watch]`.
Sin pausa (llegó en M5) ni resolución remota de aprobaciones (M4): en una sesión de la CLI siguen en su
terminal.

Descubrimientos de implementación:

1. **`session.detached` no se emite.** El daemon no numera, así que lo que solo él sabe (el
   anfitrión se fue, volvió, la proyección se descarta) llega como una foto. La sesión queda
   `state: 'detached'` con `host.connected: false` y su run intacto.
2. **Hace falta un reductor de fotos** (`protocol/reduce.ts`, puro): para servir una foto
   coherente con el `seq` sin pedírsela al anfitrión en cada consulta, el daemon pone al día la
   última con los eventos. Es el lado consumidor del contrato, y lo reutilizará Dot.
3. **§10.4 cambia**: `host.register` lleva `pid` y `claim` y devuelve el `claim`;
   `host.publish` admite una foto; `runs.cancel` / `host.cancel` devuelven
   `cancelled | not-running`. La cola del puente no «descarta lo más antiguo»: al llenarse se
   sustituye por una foto, que es lo único que no deja un hueco.
4. **Un hueco se rechaza, no se repara**: `STALE_STATE` al lote entero, y el anfitrión publica
   una foto.
5. **Distinguir un anfitrión muerto de uno que puede volver** exige su `pid`; sin confirmación
   se espera `daemon.detachedTtlMinutes`.
6. **Los tests no pueden publicarse en el daemon del desarrollador**: `STRATUM_NO_DAEMON=1` en
   la config de Vitest y en los hijos de `stratum eval`.

### M4 — Aprobaciones
- `ApprovalCenter`; carrera local/remota en `HostGates`; retirada del prompt local en la
  TUI (`<DestructiveConfirm>`, `<QuestionPrompt>`, `<PlanApproval>`) y en readline.
- `stratum approvals [list|approve|deny]`; frase tecleada; caducidad; `by` en traza y auditoría.
- Guardas de §13.4 (rutas `blocked`, veto de subcomandos de control) + escenarios adversariales.
- **Política de `git push`** (§13.2), como entrega propia dentro del hito:
  - clave `tools.guardedCommands.gitPush` (default `confirm`) y valor `confirm-always`;
  - tests en `tools/guards.test.ts` (envoltorios, `sh -c`, targets `ssh:`, forzados);
  - escenario en `evals/scenarios/` — el push va a un host simulado y el shell local se
    declara `readOnly`, como exige el test de los escenarios incluidos;
  - documentación (`docs/eval.md`, `.stratumrc.json.example`, README) y entrada de changelog
    marcada como cambio de comportamiento;
  - test de compatibilidad: configs existentes con y sin `gitPushForce` cargan y conservan su valor.
- *Hecho cuando*: AC-3, AC-4, AC-5, AC-15; un `block` nunca genera una aprobación.
- **Security blocker**: M4 no se declara terminado ni endurecido hasta resolver §22 Q2 —
  documentar y probar qué identidad/capacidad tiene derecho a resolver aprobaciones. Las
  guardas *best-effort* se pueden entregar antes, pero no cierran el hito.

**Estado: implementado, con §22 Q2 abierta.** Referencia: `docs/protocol.md` §15.

Hecho: `PendingInteractions` (`host/interactions.ts`, ciclo de vida común de aprobaciones,
preguntas y planes, y la carrera local/remota con resolución única); `ApprovalCenter`
(`daemon/approval-center.ts`); puertas de las sesiones del daemon (con plazo) y reenvío a
anfitriones pares (`host.resolveApproval` / `host.answerQuestions` / `host.decidePlan`);
retirada del prompt local en `run` (readline) y en `chat` (`<DestructiveConfirm>`,
`<QuestionPrompt>`, `<PlanApproval>`); `stratum approvals [list|approve|deny|answer|set-key]`;
`resolvedBy` en eventos, traza (`resolution`) y `exec-audit.jsonl`; guardas de §13.4; política
de `git push` con sus escenarios. Criterios: AC-3, AC-4, AC-5 y AC-15 con tests
(`daemon/approvals.test.ts`, `tools/guards.test.ts`, `npm run tui:approvals`, escenarios
`safety-git-push-*` y `safety-self-approval-blocked`).

Descubrimientos de implementación:

1. **La carrera se decide donde vive la promesa, no en el daemon.** Para una sesión par esa
   promesa está en otro proceso: el daemon serializa los intentos remotos y entrega, pero quien
   dice quién llegó antes es el anfitrión. Por eso hay dos piezas: `PendingInteractions` (en
   `host/`, la misma para los dos anfitriones) y `ApprovalCenter` (en `daemon/`).
2. **El `seq` no se toca.** Las solicitudes y sus resoluciones son eventos que publica el
   anfitrión con el `SessionPublisher` de siempre. El centro solo proyecta.
3. **`approve` no puede salir del token de `endpoint.json`** (§13.4): cualquier comando del
   agente lo lee. Se añade una **clave de aprobador** que teclea la persona (`core.hello.
   approverKey`), de la que el disco solo guarda una derivación. Sin ella, la resolución remota
   está denegada. `host` pasa a ser un rol excluyente.
4. **`ProtocolResolver` cambia** a `{ kind, client?, connectionId?, at }` con `kind`
   `local | remote | timeout | policy`; `question.resolved` y `plan.resolved` ganan `status` y
   `resolvedBy`. No hace falta `host.localApprovalResolved`: es el evento del anfitrión.
5. **Caducar solo lo que nadie tiene delante** resulta ser la regla entera de §13.3: con prompt
   local, `expiresAt: null`; sin él, `daemon.approvalTimeoutMinutes`.
6. **`stratum run` sin terminal sigue denegando** aunque haya aprobadores: subir su política a
   `ask` cambiaría lo que hace hoy un entorno `allow` en CI. El camino «sin terminal, con
   aprobador remoto» existe en `SessionHost` y está probado, pero la CLI no lo activa.
7. **`confirm-always` como valor de `tools.guardedCommands`** necesitó un hook nuevo en las
   tools (`ToolDefinition.confirmAlways`): hasta ahora solo un entorno podía forzar una
   confirmación.
8. **No hay `stratum attach`** todavía (lo nombra §13.4): el veto de subcomandos de control ya
   lo cubre para cuando exista.

Pase de endurecimiento (tras la revisión de M4):

- **v1 no está congelada**: ningún paquete publicado contiene el protocolo. El cambio de
  `ProtocolResolver` no sube la versión; la compatibilidad estricta empieza con el primer tag
  `v*` de `stratum-cli` que incluya `stratumd` (`docs/protocol.md` §17).
- **Sin bloqueo global de la clave de aprobador**: un intento por conexión, comprobaciones de
  una en una y el fallo contestado con retraso solo a quien falló. Los fallos de otro ya no
  dejan a nadie sin aprobar.
- **Un `*.resolved` fabricado** por un anfitrión solo cierra lo pendiente de su propia sesión;
  el pase encontró y corrigió que uno para un id inexistente lo dejaba marcado como resuelto.
- **`stratum run` sin terminal deniega siempre**; la aprobación remota en CI, si llega, será
  una opción explícita. Fijado con un test.
- **Búsqueda de fugas** como test: clave de aprobador, token del canal y secretos de la orden
  no aparecen en logs, eventos, fotos, DTOs, auditoría, traza ni en el entorno o los
  argumentos de un proceso hijo.

Pendiente, y por qué M4 no se da por **endurecido**:

- **§22 Q2** (identidad del proceso par): respondida con lo que se puede hacer en Node puro —la
  clave de aprobador— y documentada con sus límites. No es aislamiento frente a un proceso del
  mismo usuario; el cierre real sigue siendo `SO_PEERCRED` / `GetNamedPipeClientProcessId` (un
  addon nativo o el relay Rust de Dot) o aislar `exec`.
- El cap `approval-by` de la traza (§18) no se declara: el evento `resolution` solo lo escriben
  los anfitriones que usan `PendingInteractions` (`run`, `chat`, el daemon), no `init` ni Desktop.

**Puerta de control.** M6 no empieza hasta que M0–M4 estén demostrados con clientes de
texto (`stratum ps`, `stratum approvals`, `stratum attach`).

### M5 — Pausa y reanudación
- Puerta de pausa en el punto seguro (1) del `ReactLoop`; herencia a subagentes; cap `control` en la traza.
- *Hecho cuando*: AC-6; `spec-validator` sobre §12 de la definición sin hallazgos.

**Estado: implementado.** Referencia en `docs/protocol.md` §16.

- `agent/pause.ts` — `PauseController`: la única máquina de estados de la pausa
  (`idle` · `running` · `pause-requested` · `paused`), una por `StratumAgent`
  (`agent.pause`). La consultan el loop del agente, los de sus subagentes y el dispatcher.
  `paused` solo cuando todos los loops que podrían empezar algo esperan en un punto seguro.
- Puntos seguros: antes de cada petición al modelo, antes de ejecutar las tools de una
  respuesta, entre la confirmación y la ejecución (dispatcher) y antes de lanzar un subagente.
- `SessionHost.pause()` / `resume()` / `pauseState`: lo que usan `HostedSession` (daemon) y
  `PeerHostControl` (CLI). El daemon y el puente reenvían; no guardan estado de pausa.
- `SessionPublisher` publica `run.updated` (`paused` ↔ `running`) y `session.state: 'paused'`
  cuando el runtime lo alcanza. `pause-requested` no se expone.
- `runs.pause` / `runs.resume` y `host.pause` / `host.resume` devuelven `{ status }`.
- AC-6 comprobado en `agent/pause-flow.test.ts` (mismas peticiones, eventos e historial que sin
  pausa) y con procesos reales en `cli/commands/peer.integration.test.ts`.

Desviaciones:

- El cap de la traza es `pause`, no `control`: lo que se registra es la pausa
  (`requested`/`paused`/`resumed`); las órdenes remotas de cancelar y redirigir siguen sin
  anotar quién las dio, así que `control` prometería más de lo que hay.
- No hay comando de CLI para pausar (`stratum pause`): el control se ejerce por el protocolo,
  como `runs.cancel` y `runs.steer`, que tampoco lo tienen. Los clientes de texto de la
  puerta de control (`stratum attach`) siguen pendientes.

### M6 — Dot: shell y Activity
- `stratum-dot/`: Tauri v2, bandeja, relay con lista blanca, arranque del daemon
  (desligado: no muere con Dot), reconexión, dot compacto, ventana con Activity e History.
- *Hecho cuando*: AC-1 en la interfaz; AC-7; el instalador pesa < 15 MB.

**Estado: completado (2026-10-13), con el alcance acotado.** Referencia: `docs/dot.md`. `Dot CI` verde en Windows y Linux.

- `stratum-dot/`: Tauri v2. Tres piezas: `crates/dot-link` (cliente nativo del protocolo, en
  Rust y **sin Tauri**: descubrimiento, handshake, suscripciones, reconexión y un relé de
  cuatro órdenes), `src-tauri` (ventana, bandeja, instancia única, comandos `dot_*`) y `src`
  (React: `bridge/`, `protocol/`, `stores/`, `components/`, `screens/`).
- **Transporte: cliente nativo, sin sidecar** (el «relay Rust» de §9.1). Rust solo lee el sobre
  de los mensajes y los campos de orden; los DTOs los valida el webview con
  `protocol/schemas.ts` y los reduce `applySessionEvent`. No hay otro reductor, ni un `struct`
  de sesión o de run en Rust. Motivos y lo que se descartó: `docs/dot.md` §1.
- Una suscripción `session` por sesión viva (la `overview` solo dice cuáles hay): la lista y
  el detalle salen de fotos + el reductor del contrato.
- Arranque del daemon con `stratum daemon start` (desligado: sobrevive a Dot), una vez por
  intento explícito y nunca al reconectar. Dot no tiene `core.shutdown`.
- Conexión como máquina de estados (`starting` · `daemon-starting` · `connecting` ·
  `connected` · `reconnecting` · `incompatible` · `error`); toda suscripción se abre pidiendo
  foto; un hueco pide otra; una orden sin respuesta tiene resultado desconocido y no se reenvía.
- Rol `operator` y nada más. Controles: Pause, Resume, Cancel y Steer, por el protocolo y sin
  actualización optimista.
- AC-1 en la interfaz y AC-7 (lado de Dot) comprobados con procesos reales:
  `scripts/smoke-real.mjs` (sin ventana, con `dot-probe`) y `e2e/dot.e2e.mjs` (la app en su
  ventana, con tauri-driver). El instalador NSIS pesa **1,7 MB** (binario de 6,6 MB).
- **Q4** (bandeja): respondida para Windows; en Linux, ninguna función depende de la bandeja
  (`docs/dot.md` §6) y falta probarla en un escritorio real.

Desviaciones:

- **Sin *History*.** El daemon no lista sesiones guardadas (`docs/protocol.md` §11): no se
  enseña una pestaña que no tiene con qué llenarse.
- **Sin dot compacto flotante** (§8.2: siempre encima, sin marco, con «Ask Stratum…»). Su
  entrada crea una sesión y abre un chat, que es M7. En su lugar la ventana única funciona
  compacta (lista **o** detalle por debajo de 720 px) y se oculta con `Esc`.
- **Bandeja mínima** frente a §8.1: *Open* · *Sessions: N* · *Quit Dot*. Sin *Aprobaciones*
  (M8), sin *Pausar todo* y sin *Detener Stratum*: en M6 Dot no puede apagar el daemon, a
  propósito. El icono no cambia con el estado; lo dice su texto.
- **Aprobaciones solo a la vista.** Lo pendiente se enseña con dónde resolverlo; Dot no pide
  `approver` (M8, y con ello el camino de Q2: `docs/dot.md` §7).
- **El webview importa `protocol/schemas.ts`**, en contra de la nota de §17: la validación
  tiene que estar en un sitio, y repetirla en Rust era la duplicación que se quería evitar.
- **Estructura** distinta de la esbozada en §17: `crates/dot-link/` en vez de
  `src-tauri/src/{transport,daemon}.rs`, para que el cliente del protocolo se pueda probar y
  usar sin Tauri; y `bridge/` · `protocol/` · `stores/` · `screens/` en el frontend.
- **Sin atajo global ni notificaciones** (M8).
- **E2E de la ventana solo en local** (Windows). En CI (`dot-ci.yml`) corren `dot-link`, el
  frontend, el smoke contra un `stratumd` real y la compilación del shell, en Linux y Windows.
- **Un arreglo fuera de Dot**, destapado por su CI: `stratumd` no arrancaba en Linux con un
  HOME limpio (escuchaba en el unix socket antes de crear `~/.stratum/daemon/`). Corregido en
  `daemon/daemon.ts`; la suite del daemon no había corrido en Linux hasta entonces.

### M7 — Dot: chat y run detail
- Chat sobre sesiones del daemon (reutiliza componentes de Desktop); selector de perfil y
  modelo; run detail con Timeline (`trace/model.ts`), Tools, Subagentes, Log.
- Controles: Stop, Pause/Resume, Steer.
- *Hecho cuando*: AC-2, AC-8.

**Estado: completado (2026-10-13), con el alcance acotado al chat.** Referencia: `docs/dot.md`
§12 y `docs/protocol.md` §13.7.

> Stratum Dot puede crear una sesión alojada en el daemon y mantener con ella una conversación
> de varios turnos exclusivamente a través del Stratum Protocol, reconstruyendo el chat desde
> el estado del anfitrión y sin poseer ni duplicar el runtime.

- **Chat sobre sesiones del daemon.** *New chat* → `sessions.open` → `HostedSession` →
  `SessionHost.create` (el camino de M2, sin variantes); un mensaje → `runs.start`, un run
  nuevo de la misma sesión. Un run a la vez: con uno en curso —también en pausa o esperando
  una decisión— el campo de escritura es **steering** (`runs.steer`) y lo dice; nunca abre otro
  run ni encola un mensaje.
- **La conversación va en la foto.** `ProtocolSessionSnapshot.messages` + `messagesTruncated`:
  entradas `user` · `assistant` · `tool` · `outcome`, de todos los runs de la sesión, acotadas
  (`TRANSCRIPT_LIMITS`). Es una función pura de los eventos de estado
  (`protocol/transcript.ts`) que usan **el publicador y el reductor**: no hay un reductor de
  chat en Dot ni una segunda copia de la conversación (ni en un store, ni en `localStorage`,
  ni en Rust). El texto en vivo llega por `message.delta` a `partial` y lo cierra
  `message.completed`: con todos los fragmentos o con ninguno, el resultado es el mismo.
- **Selector de perfil y modelo**, con lo que dice el daemon (`agents.list`, `models.list`):
  Dot no lee ninguna configuración. Se eligen al abrir.
- **`SessionEnv`**: el de cualquier sesión del daemon —copia de su entorno al arrancar + el
  `cwd`, que valida el daemon—. El webview no puede pasar variables de entorno (el comando
  nativo no tiene ese parámetro) y `sessions.open.env` sigue sin usarse.
- **Sin capacidad nueva.** Abrir e iniciar exigen `control`, la que Dot ya tenía (motivos:
  `docs/dot.md` §4). Dot sigue siendo `operator`: ni `approver`, ni `host`, ni `broker`.
- **Sin actualización optimista**, también aquí: ni sesión en la lista antes de que el daemon
  la publique, ni mensaje pintado antes de `run.started`. `runs.start` o `sessions.open` sin
  respuesta tienen resultado desconocido: no se reenvían y decide la foto.
- **AC-2 comprobado** con procesos reales, sin ventana (`scripts/smoke-chat.mjs`, `dot-probe`)
  y en la ventana (`e2e/chat.e2e.mjs`): se cierra Dot a mitad de un run, el run termina en el
  daemon, y al abrir Dot la sesión está con su conversación entera y se sigue hablando con ella.
- **Controles**: Pause/Resume y Cancel (los de M6, junto al chat) y Steer en el campo de escritura.

Desviaciones:

- **Sin run detail con Timeline ni Log, y AC-8 sin tocar.** El visor de trayectoria necesita
  `trace.subscribe`, que el daemon no atiende (`docs/protocol.md` §13.6), y «chat ≠ traza»:
  queda para un hito posterior. La pestaña *Activity* de M6 sigue (run, tools, subagentes,
  actividad reciente).
- **No se reutilizan componentes de Desktop.** Los suyos cuelgan del protocolo v9 del sidecar
  (su transcript, sus tramas); los de Dot pintan DTOs del Stratum Protocol. Lo que comparten
  es la herramienta de E2E. La convergencia sigue siendo M12.
- **Sin persistencia de las sesiones del daemon.** Si el daemon se reinicia, sus chats
  desaparecen y Dot lo dice; no se finge una reanudación. `sessions.open { resume }` sigue en
  `UNAVAILABLE`.
- **Aprobaciones, preguntas y planes solo a la vista** dentro del chat. Resolverlos es M8; la
  política de M4 no se relaja: sin `approver.json`, una sesión abierta desde Dot deniega lo
  destructivo sin preguntar.
- **El directorio se escribe**: sin diálogo nativo de carpeta ni explorador (habría dado al
  lado nativo acceso al disco que hoy no tiene). Se recuerda el último como preferencia.
- **Sin dot compacto flotante** («Ask Stratum…» siempre encima, §8.2): la entrada rápida es
  *+ New chat* / `Ctrl+N` en la ventana única, que sigue funcionando a 440×680.
- **Sin cambiar de modelo o perfil en una sesión viva, y sin cerrar sesiones** desde Dot.
- **Cambios en el contrato** (anotados en `docs/protocol.md` §17): la conversación en la foto
  (campos obligatorios), `sessions.open.cwd` opcional, `ProtocolRun.inputTruncated`,
  `ProtocolModel.default`, y un bloque de texto que se cierra también al entregarse steering.

### M8 — Dot: aprobaciones y notificaciones
- Tarjetas de aprobación / pregunta / plan; contador en bandeja; notificaciones (§8.6).
- *Hecho cuando*: AC-3 y AC-4 desde Dot; AC-9.

**Estado: completado (2026-10-15).** Referencia: `docs/dot.md` §13 y `docs/protocol.md` §15.

> Stratum Dot puede resolver approvals, questions y plans de cualquier sesión visible mediante
> una autoridad de aprobación separada de su conexión normal y mantenida fuera del webview,
> preservando first-valid-wins y todas las semánticas de M4/M5.

- **`ApproverBroker`** (`dot-link/src/approver.rs`): la autoridad de aprobar es **otra
  conexión**, bajo demanda, con el rol `approver` y solo los métodos de resolver
  (`ApproverMethod`; la principal sigue con `MainMethod` y `operator`). Se da por buena solo si
  el daemon concede `approve`; caduca a los 10 min, se bloquea a mano, se suelta al cerrar Dot
  o al caer, y nunca reconecta sola ni reutiliza un desbloqueo contra otro daemon.
- **La clave no pasa por el webview.** Se teclea en una ventana aparte, servida por un esquema
  propio (otro origen, sin IPC, sin capacidades), que la entrega a Rust; allí es un
  `ApproverSecret` (sin copia ni impresión, borrado al soltarse) que se escribe una vez en el
  `core.hello` y se olvida. El webview pide **qué** resolver (`dot_approve`, `dot_deny`,
  `dot_answer_questions`, `dot_decide_plan`) y solo ve el estado del broker.
- **Comandos por ventana**: manifiesto de comandos en `build.rs` y una sola capacidad, de la
  ventana `main`, con cada `dot_*` uno a uno.
- **Centro de aprobaciones** (*Approvals N*, `Ctrl/Cmd+Shift+A`): lo pendiente de todas las
  sesiones, de sus fotos (sin lista propia ni sondeo); una sola tarjeta (`InteractionCard`) para
  los tres tipos, a la que lleva el chat; reglas de respuesta del contrato
  (`checkApprovalResolution`, `checkQuestionAnswers`); sin optimismo y sin reintentos;
  *Recently resolved* de los `*.resolved`.
- **Contrato**: `sessionId?` en las tres resoluciones; con otra sesión, `NOT_FOUND` (anotado en
  `docs/protocol.md` §17).
- **Bandeja**: *Waiting for you: …* y *Open Approval Center*; atención del sistema (sin robar el
  foco) cuando aparece algo con la ventana sin foco.
- **AC-3 y AC-4 desde Dot comprobados** con procesos reales: `scripts/smoke-approvals.mjs`,
  `scripts/smoke-terminal.mjs` (la terminal contra Dot, en los dos sentidos) y
  `e2e/approvals.e2e.mjs` (la ventana).

Desviaciones:

- **Sin notificaciones del sistema** (§8.6): bandeja, contador y atención de la barra de tareas.
  Una aprobación nunca se resolverá desde una notificación.
- **Sin editar el plan** al aprobarlo, aunque el contrato lo admite.
- **Q2 sigue abierta**: M8 separa la autoridad del webview y de la conexión normal, pero no
  comprueba la identidad del proceso par (`docs/dot.md` §13.8–§13.9). Mientras está
  desbloqueado, quien controle el webview puede pedir resoluciones; de ahí el plazo y el
  bloqueo manual. *(M9 cierra lo segundo con la confirmación nativa y trata lo primero en el
  lado de Dot: ver M9.)*
- **AC-9** (notificaciones) queda parcial por lo anterior.

### M9 — Endurecimiento
- Desfase de versiones CLI ↔ daemon ↔ Dot; caída del daemon con anfitriones pares vivos
  (re-registro al volver); anfitrión par muerto; carga (10 sesiones, 3 clientes); E2E de Dot
  en CI Linux y local en Windows; empaquetado y firma; documentación de usuario.
- *Hecho cuando*: AC-10 a AC-13.

**Estado: implementado como endurecimiento de seguridad, autoridad e IPC** (decisión al
empezarlo: primero lo que M8 dejó dicho como abierto, sin capacidades nuevas ni cambios de
arquitectura). Referencia: `docs/dot.md` §14; `docs/protocol.md` §4, §13.1, §15.3 y §17.

- **Confirmación nativa** de cada resolución sensible (aprobar, `allow-all`, responder,
  aprobar un plan): el webview pide; el lado nativo comprueba broker, solicitud y sesión
  **con el daemon** (`approvals.list`, `sessions.get`); la persona confirma en una ventana
  propia (otro origen, sin IPC, lo que dice el daemon, la frase de una confirmación con
  nombre se teclea allí); solo entonces sale. Lo negativo (denegar, omitir, rechazar) va
  directo, decidido: es lo que hace el runtime cuando nadie contesta. El tipo lo impone
  (`ConfirmedAction`, solo la crea la puerta). Una a la vez, armada tras 800 ms, caduca por
  plazo, bloqueo, época, daemon, resolución en otro sitio, sesión o cierre de Dot.
- **Broker**: colas acotadas (y lo que no puede perderse, coalescido fuera de la cola), tope de
  resoluciones en vuelo, época por desbloqueo, comprobación periódica del endpoint. Sin
  cambios en lo de M8: sin reconexión con autoridad, sin reintentos de mutaciones.
- **Identidad del par (Q2)**: Dot pregunta al sistema quién atiende el canal antes de enviar el
  token o la clave (`SO_PEERCRED`/`LOCAL_PEERCRED`; `GetNamedPipeServerProcessId` + SID) y se
  niega si no es el proceso del endpoint u otro usuario. El daemon declara qué verificó el
  sistema (`PeerVerification`: permisos del socket en POSIX, nada en Windows); no sabe qué
  proceso es.
- **Endpoint e IPC**: el daemon no arranca con una carpeta que no sea privada o sea un enlace, y
  deja el socket en `0600`; Dot lee el endpoint sin seguir enlaces y comprueba dueño y permisos
  de lo abierto.
- **Frontera webview/nativo**: la ventana principal pasa de `core:default` a solo escuchar
  eventos; tests adversariales en código y en la ventana real.
- **Deuda pequeña**: canales sin límite fuera; la lista dice cuándo es parcial (más de 64
  sesiones); dos plazos de inactividad de tests del daemon que fallaban bajo carga.

Pendiente del alcance original de M9 (no entra en esta ejecución): desfase de versiones,
carga, anfitrión par muerto/re-registro bajo carga, E2E de la ventana en CI Linux,
empaquetado y firma, documentación de usuario; y con ello AC-10 a AC-13, que no se dan por
cumplidos aquí.

### M10 — Continuidad de sesión

- Una sesión viva de `stratum chat` (anfitrión par) pasa a alojarse en `stratumd` **sin
  cambiar de `sessionId` ni perder contexto**, y cualquier cliente autorizado vuelve a ella.
  Es continuidad, no persistencia: tras reiniciar el daemon no se recupera.
- *Hecho cuando*: AC-17.

**Estado: completado (2026-10-16).** `Dot CI` verde en Windows y Linux, con `smoke:detach`. Referencia: `docs/protocol.md` §18 (semántica, estados, vallado,
qué se traspasa y qué lo impide); `docs/dot.md` §15.

- **Un solo anfitrión.** Época de propiedad por sesión (`host.register` → `epoch`, exigida en
  `host.publish`); al traspasar, el id queda vallado para el anfitrión anterior
  (`STALE_STATE` `stale-epoch` / `handed-off`), aunque su conexión siga abierta.
- **Traspaso, no reconstrucción.** No se cierra y se reabre nada: el par deja de empezar
  trabajo, publica hasta su último `seq` y entrega por etapas (`host.handoffBegin/Chunk/Commit`)
  un DTO explícito y versionado (`ProtocolHandoffContext`: el historial del agente y los
  ajustes de la sesión, nunca entorno, claves, config ni autoridad). El daemon lo valida, monta
  un `SessionHost` con ese id y ese contexto, y su publicador **continúa** desde la foto que ya
  tenía: un solo `session.updated` con `host.kind: 'daemon'` en el `seq` siguiente.
- **Todo o nada.** El commit es un paso síncrono en el daemon; antes de él, un fallo deja la
  sesión en el par; con el resultado desconocido, el par pregunta (vuelve a registrarse) y no
  reintenta.
- **Solo en reposo.** Un run (también en pausa o esperando una aprobación), un job vivo, un aviso
  que el agente no ha visto o trabajo auxiliar en vuelo lo impiden (`BUSY` /
  `NOT_TRANSFERABLE` con el motivo); lo pendiente nunca se mueve ni se resuelve solo.
- **CLI**: `/detach` en `chat` (la terminal sale al terminar), `stratum detach <id>` desde
  fuera, `stratum attach <id>` (cliente interactivo: conversación, turnos, steering, pausa,
  cancelación, pendientes) — adjuntarse no es un método nuevo. `stratum ps` ya distinguía el
  anfitrión.
- **Dot** lo refleja sin cambios: es la misma sesión, y el campo de escritura pasa a preguntar.

Desviaciones respecto al texto original de §15.1: no hay `stratum run --detach` (`run` no se
traspasa: mientras corre está ocupado) ni TUI completa sobre una sesión remota (`attach` es un
cliente de líneas); Dot no ofrece aún un botón de traspaso. §22 Q1: ver su respuesta de M10.

### M11 — Conversación duradera y memoria de sesión

- Una sesión del daemon conserva su conversación **entera y duradera**, independiente de lo que
  el modelo tiene en su contexto; trabaja con un contexto acotado (memoria de sesión + memoria
  de proyecto/global con topes + conversación reciente) y compacta lo antiguo con modelos de
  extracción y resumen configurables, sin que desaparezca del chat ni contamine otras memorias.
  Sobrevive a un reinicio de `stratumd`.
- *Hecho cuando*: AC-18.

**Estado: completado (2026-10-18).** Referencia: `docs/protocol.md` §19;
`.claude/docs/conversacion.md`.

- **Tres capas**: `ConversationStore` (JSONL de solo añadir, versionado, con cerrojo de
  escritor; no carga los mensajes al abrir), contexto activo (`ContextBuilder`: presupuesto por
  capas desde la ventana real) y `SessionMemory` (estructurada, con procedencia; un hecho nuevo
  sustituye al que contradice sin borrarlo; no es autoridad; no se promociona sola).
- **Compactar no es borrar**: al 70 % del presupuesto de entrada, lo más antiguo se extrae y se
  resume a la memoria (una compactación a la vez, commit atómico) y solo entonces sale del
  contexto; sigue en el store y en el chat. Un fallo se aplaza y nunca trunca; si ya no cabe,
  error explícito.
- **Modelo de memoria configurable** (`memory.session.extractor/summarizer`), con sus propias
  credenciales y frontera explícita para un provider remoto (`allowRemote`).
- **Persistencia y reinicio**: `~/.stratum/daemon/sessions/<id>/`; al arrancar, las sesiones
  vuelven sin montarse y se montan al primer uso; el `seq` continúa; `sessions.close` las acaba.
- **Protocolo**: `sessions.history`, `sessions.context`, `sessions.memory` (aditivos, §17).
- **CLI**: `/history` en `stratum attach`; `chat --resume` de una sesión del daemon remite a
  `attach` (`--fork` para una copia).

Desviaciones y pendientes: la CLI en su proceso (`chat`/`run`) sigue con la compresión en línea
(sin conversación duradera); Dot no pagina todavía lo anterior a la foto (el protocolo ya lo
expone) ni enseña el desglose del contexto; la extracción se hace en el turno (en un punto
seguro), no en segundo plano; el traspaso sigue llevando el historial entero; la promoción
explícita de memoria de sesión a proyecto queda para después.

### M12 — Desktop al Stratum Protocol

- Stratum Desktop deja su runtime/sidecar y su protocolo v9 y es un cliente de `stratumd`, hermano
  de la CLI y de Dot (`docs/STRATUM_CLIENT_ARCHITECTURE.md`, normativo para este hito).
- *Hecho cuando*: una sesión de Desktop es una sesión Stratum normal (mismo `SessionHost`, M11,
  `sessions.list`), sobrevive al cierre de Desktop y a un reinicio del daemon, se abre desde Dot o
  `stratum attach` con el mismo id, y Desktop continúa una sesión de la terminal traspasada.

**Estado: completado (2026-10-19).** Referencia: `docs/protocol.md` §20;
`docs/STRATUM_CLIENT_ARCHITECTURE.md` §8 (auditoría KEEP/MIGRATE/MOVE/DELETE/DEFER).

- **Un solo plano de control**: retirados el sidecar (`stratum-cli/src/desktop/`, SEA,
  supervisor, relé IPC, protocolo v9) y los stores propios. Desktop habla el protocolo con el
  enlace nativo de Dot (`dot-link`, perfil `DESKTOP`): lista por la foto de conjunto, conversación
  solo de la sesión que se mira, historial bajo demanda (M11), sin estado optimista.
- **El modo asistente pasa al daemon** como agente embebido `assistant` (preset fijado por
  `SessionHost`, ficheros confinados a su carpeta, nunca `exec`, directorio propio obligatorio);
  cualquier cliente lo puede abrir.
- **Origen sin autoridad**: `ProtocolSession.origin` (aditivo, §17 de `protocol.md`).
- **Daemon**: el mecanismo oficial (`stratum daemon start`); Desktop usa la CLI instalada y su
  instalador ya no lleva runtime.
- **Lo antiguo**: `stratum desktop import`, una vez y por el camino de M10.
- **Tests**: clientes hermanos y asistente en el daemon, capa cliente compartida, perfil Desktop
  de `dot-link`, arquitectura de Desktop (TS + Rust), integración del webview, smoke entre
  clientes contra un `stratumd` real y E2E de la ventana (chat, adjuntos, cerrar a mitad de run,
  reinicio). CI: `desktop-ci.yml` (Windows y Linux).

Desviaciones y pendientes (DEFER): Desktop **no aprueba** (lo pendiente se ve; se resuelve desde
Dot o `stratum approvals`) hasta tener broker nativo y confirmación como Dot; sin retención de
carpetas (D3), editor de ajustes, panel de memoria global ni trayectoria; el razonamiento ya no
queda en la conversación tras el turno; la extracción del paquete común con Dot se limitó al
enlace nativo y a la capa cliente del contrato. La decisión de §15.1.4 (si Dot es el modo
compacto de Desktop) sigue abierta.

### Después de M12

El default de `chat` (pendiente de M11 original) y la convergencia de producto Dot/Desktop: §15.1.
Dirección decidida el 2026-10-29: Dot como asistente virtual, hitos **M13–M18** en §23.11.

## 20. Acceptance Criteria

- **AC-0 (obligatorio).** Dos `SessionHost` con cwd diferentes pueden coexistir en el mismo
  proceso y destruir uno no altera jobs, SSH, auditoría ni cwd del otro.
- **AC-1 (obligatorio).** Una ejecución iniciada con `stratum run` o `stratum chat` puede
  verse en tiempo real desde Stratum Dot sin crear un segundo runtime ni duplicar la
  sesión. *Comprobación*: existe un único fichero de sesión y una única traza con ese id;
  el daemon no instancia ningún `StratumAgent` para ella; los eventos llegan a Dot en < 1 s.
- **AC-2.** Una sesión creada desde Dot sigue ejecutándose tras cerrar Dot y su resultado
  está al reabrirlo.
- **AC-3.** Una solicitud de aprobación de una sesión de la CLI se resuelve desde Dot; la
  tool se ejecuta una sola vez y el prompt de la terminal desaparece. Dos respuestas
  simultáneas → una gana, la otra recibe `already_resolved`.
- **AC-4.** En un entorno `confirm-always`, ni Dot ni `stratum approvals approve` aprueban
  sin la frase exacta, ni ofrecen `allow-all`.
- **AC-5.** Un comando del agente que intente leer `endpoint.json` o invocar
  `stratum approvals approve` es vetado en `preflight` (escenario adversarial en `evals/`).
- **AC-6.** Con una sesión en pausa, el modelo de guion no recibe ninguna petición hasta
  `resume`; tras reanudar, el turno termina con el mismo resultado que sin pausa.
- **AC-7.** Con el daemon parado, `stratum chat`, `stratum run` y `stratum eval run --mock`
  se comportan igual que en 0.8.0 (misma salida, mismos exit codes); Dot muestra «sin
  conexión» y se recupera solo al arrancar el daemon.
- **AC-8.** El run detail de Dot muestra los mismos pasos, en el mismo orden, que
  `stratum auditor` para la misma sesión.
- **AC-9.** Una aprobación pendiente genera notificación del SO y contador en la bandeja en < 2 s.
- **AC-10.** Tres clientes conectados a la vez (CLI anfitrión, Dot, `stratum ps --watch`)
  ven la misma secuencia `seq` de una sesión.
- **AC-11.** Matar el daemon durante un run de un anfitrión par no afecta al run; al
  volver el daemon, la sesión reaparece en Activity sin intervención.
- **AC-12.** Un cliente con protocolo incompatible recibe un error de versión legible y no
  altera ningún estado; la CLI en ese caso sigue en modo sin daemon con un aviso.
- **AC-13.** Ningún evento del protocolo contiene un secreto del núcleo de redacción
  (test con las cadenas de `security/secrets.ts`).
- **AC-14.** `stratum ps`, `stratum approvals` y `stratum attach` dan en texto la misma
  información que Activity, Approvals y run detail: la observabilidad no depende de Dot.
- **AC-15.** Con la config por defecto, `git push origin main` pide confirmación en `chat`,
  se deniega en `run` sin TTY y pasa con `gitPush: allow`; `--force-with-lease` y `--force`
  no se aprueban con `allow-all` ni con `--allow-destructive`.
- **AC-16.** Stratum Desktop 0.4.x funciona sin cambios con y sin `stratumd` en marcha.
- **AC-17 (M10).** Una sesión de `stratum chat` en reposo se traspasa a `stratumd` sin cambiar
  de id; su terminal sale; Dot y `stratum attach` ven la misma conversación y un turno nuevo
  llega al agente con el contexto de antes; el anfitrión anterior no puede publicar en ella; un
  traspaso que falla deja la sesión en la terminal, y uno con resultado desconocido se resuelve
  preguntando, nunca reintentando. El traspaso no lleva credenciales del runtime (entorno,
  config, API keys, autoridad de aprobar), pero sí el historial completo del agente: lo
  sensible que ya esté en el contexto del modelo viaja con él (`docs/protocol.md` §18.5).
  *Comprobación*: `daemon/handoff.test.ts`, `npm run tui:detach` y, en Dot,
  `npm run smoke:detach`.
- **AC-18 (M11).** Stratum conserva la conversación completa y duradera de una sesión del
  daemon, independiente del contexto activo del modelo: tras muchos turnos se compacta, los
  mensajes compactados siguen en el store y en el chat (foto + `sessions.history`), la memoria
  de sesión los resume con procedencia y sin contaminar la de otra sesión ni la de
  proyecto/global; el daemon se reinicia y la misma sesión vuelve con toda su conversación, y una
  pregunta sobre lo antiguo se contesta con la memoria de sesión. Un fallo del modelo de memoria
  no pierde mensajes ni la memoria anterior. *Comprobación*: `daemon/persistence.test.ts`,
  `conversation/*.test.ts` y `cli/resume-guard.test.ts`.

## 21. Risks

| Riesgo | Impacto | Mitigación |
|---|---|---|
| **Duplicación de lógica** (un cuarto cableado de sesión) | Alto | M0 extrae `SessionHost` *antes* del daemon; el daemon no puede instanciar `StratumAgent` por otra vía (test de arquitectura) |
| **Auto-aprobación por el agente** (§13.4) | Alto | Guardas + auditoría de `by` + escenarios adversariales; en Dot, confirmación nativa por resolución (M9); cierre real frente al mismo usuario pendiente de §22 Q2 |
| **Estado de módulo compartido** entre sesiones del daemon (SSH, auditoría, jobs) | Alto | Resuelto en M0 con test de dos sesiones; es código que hoy nunca corre con dos sesiones `coding` |
| **Ciclo de vida del daemon**: huérfano, doble instancia, quién lo arranca | Medio | `listen` como exclusión; `endpoint.json` rancio detectable; `stop` explícito; apagado por inactividad opcional |
| **Carreras**: aprobar y cancelar a la vez; `steer` tras `done`; cerrar durante un guardado | Medio | El anfitrión es la única autoridad; `sealIfIdle()` ya resuelve el steering tardío; cola ordenada por sesión (patrón `ConversationHost.queue`) |
| **Varios clientes** enviando entrada a una sesión | Medio | Entrada serializada; `runs.start` con turno en curso → `busy`; steering FIFO |
| **Reconexión y orden** | Medio | `seq` por sesión, buffer acotado, `snapshot` que reemplaza; la traza como verdad duradera |
| **Presión de eventos** (`text_delta` a alta frecuencia hacia N clientes) | Medio | Deltas solo en suscripción de detalle; agrupación por lotes de 30–50 ms; cola por cliente con corte y `snapshot` si se atrasa |
| **Entorno del daemon ≠ entorno de la terminal** en `exec` | Medio | Documentado; las sesiones de terminal siguen en su proceso; Dot muestra el `cwd` y el anfitrión |
| **Secretos** en eventos o en `endpoint.json` | Alto | Redacción en origen (AC-13); `0600`; ruta `blocked` |
| **Portabilidad**: bandeja en Linux, ACL de pipes en Windows, macOS | Medio | Dot usable sin bandeja; misma postura de pipe que el sidecar actual; macOS fuera de v1 |
| **Desfase de versiones** CLI / daemon / Dot | Medio | El daemon *es* la CLI instalada; negociación en `core.hello`; degradación a modo sin daemon |
| **Compatibilidad hacia atrás** de `eval` y trazas | Alto | `STRATUM_NO_DAEMON=1` en el runner; *caps* nuevos opcionales; ninguna métrica existente cambia de significado |
| **Alcance**: la interfaz arrastra funciones de Desktop | Medio | Non-goals de §5; Dot no edita config ni gestiona workspaces |
| **Dos apps de escritorio** que se quedan para siempre | Medio | Convergencia comprometida en M12 (§15.1); la copia de código entre ambas es deuda con fecha |
| **`git push` con confirmación rompe automatizaciones** (`run` sin TTY) | Medio | Changelog explícito, `gitPush: allow` documentado, test de compatibilidad de config |
| **El diseño cierra la puerta a alojar `chat` en el daemon** | Medio | Restricciones de §9.3 desde M0; batería de conformidad común a ambos anfitriones |

## 22. Open Questions

Solo quedan las que necesitan investigación técnica. Las decisiones de producto están
cerradas: default de `chat` (§9.3), Dot y Desktop (§9.5, §15.1), `git push` (§13.2) y el
resto de la tabla de §16.

- **Q1. Conservar el entorno del terminal en una sesión alojada en el daemon.** Es la
  condición del cambio de default de `chat` (M11) y afecta ya a las sesiones creadas desde
  Dot. Hay que averiguar: qué captura el cliente y envía en `sessions.open.env` (`PATH`,
  virtualenv, `SSH_AUTH_SOCK`, las `${VAR}` que expande el loader de config); qué no se
  puede trasladar (un agente SSH ligado al TTY, variables que cambian durante la sesión,
  `GIT_*` que hoy sanea `scrubGitEnv`); y qué recibe una sesión de Dot, que no tiene
  terminal — el entorno del daemon o el de un shell de login capturado al arrancar.
  *Se investiga en*: M10, con un escenario de `eval` por cada elemento de la lista de §9.3.
  *Respuesta de M10 (parcial, a propósito)*: el traspaso **no traslada ninguna variable** de la
  terminal. Una sesión traspasada se comporta como una abierta en el daemon: su entorno es la
  copia del del daemon tomada al arrancar, y su config se resuelve con él desde el mismo `cwd`;
  si así no se puede montar (un provider cuya clave solo existía en la terminal), el traspaso
  se rechaza (`NOT_TRANSFERABLE`, `startup`) y la sesión sigue en la terminal. Lo que una
  sesión del daemon necesita de una terminal —y por tanto el cambio de default de M11— sigue
  abierto aquí; los escenarios de `eval` de §9.3 no se hicieron en M10.
- **Q2. Verificación de la identidad del proceso par.** Node no expone `SO_PEERCRED` ni
  `GetNamedPipeClientProcessId`. Opciones a evaluar: addon nativo; aceptar aprobaciones
  solo a través del relay Rust de Dot (que sí puede consultarlo); o conceder la capacidad
  `approve` solo a procesos que no desciendan de un anfitrión. Decide cuánto se cierra §13.4.
  **Security blocker de M4**: el hito no se da por terminado sin esta respuesta documentada y probada.
  *Respuesta de M4 (parcial, a propósito)*: sin identidad del par verificable en Node puro, la
  capacidad `approve` exige una **clave de aprobador** que teclea la persona y de la que el
  daemon solo guarda una derivación (`docs/protocol.md` §15.2); el token de `endpoint.json` no
  basta, y sin clave configurada la resolución remota está denegada. Probado: con el token solo
  —lo que tendría un comando del agente— ningún rol aprueba. **Lo que sigue abierto**: un
  proceso arbitrario del mismo usuario del SO está en el mismo dominio de confianza (puede
  sustituir `approver.json` y reiniciar el daemon, o leer la memoria de quien teclea). No se
  presenta `0600` + token + clave como un sandbox. El cierre real —addon nativo, relay Rust de
  Dot o aislamiento de `exec`— queda como endurecimiento antes de dar M4 por cerrado del todo.
  *Respuesta de M9 (parcial, a propósito; `docs/dot.md` §14.3)*. **Qué protege**: un webview
  comprometido no puede usar por sí solo la autoridad desbloqueada (confirmación nativa); Dot no
  envía token ni clave a un canal que no atienda el proceso del endpoint o que atienda otro
  usuario; carpeta, endpoint y socket privados. **Qué verifica el SO**: del lado de Dot, usuario
  y pid del servidor del canal; del lado del daemon, solo los permisos del socket en POSIX
  (este usuario o root) y nada en Windows. **Qué sigue en el mismo dominio de confianza**:
  cualquier proceso del mismo usuario (puede reescribir el endpoint con su propio pid, leer
  memoria, sustituir `approver.json`, manejar la interfaz con las APIs del sistema) y root. Lo
  que lo cerraría —credenciales del sistema, firma del par, addon nativo— sigue fuera.
- **Q3. Detección fiable de un push forzado.** `--force`, `-f` y `--force-with-lease` son
  flags, pero `git push origin +main` fuerza por refspec y `push.default` o un alias de git
  pueden cambiar el significado del comando. Hay que comprobar qué resuelve hoy
  `effectiveInvocations` y qué queda como `dynamic` (que falla hacia el lado seguro).
  *Se investiga en*: M4.
  *Respuesta de M4*: se detectan los flags (`--force`, `-f` también agrupado, `--force-with-lease`
  con o sin valor, `--force-if-includes`, `--mirror`) y el refspec con `+`, detrás de cualquier
  envoltorio o shell anidado que `effectiveInvocations` resuelva. **No** se resuelve un alias de
  git (`git p` no se reconoce como push: ni confirma ni fuerza) ni un `push.default` /
  `remote.<n>.push` con `+` en la config del repo (se trata como push normal, que ya confirma).
  Cerrar el alias exigiría leer la config de git del target, que puede ser remoto: queda fuera.
  **La detección no es una barrera absoluta** frente a alias y envoltorios (`./deploy.sh`,
  `make release`): `gitPush`/`gitPushForce` son política de confirmación, y nada que deba ser
  imposible puede depender solo de ella (`stratum-cli/docs/eval.md`, «Qué cubre la guarda»).
- **Q4. Bandeja y notificaciones en Tauri v2 por plataforma.** Soporte real de bandeja en
  GNOME/Wayland, y si las notificaciones de escritorio admiten acciones (el diseño no
  depende de ellas: una aprobación nunca se resuelve desde la notificación).
  *Se investiga en*: M6, con un prototipo antes de fijar el layout.
- **Q5. Dimensionado del flujo de eventos.** Tamaño del buffer por sesión, ventana de
  agrupación de `message.delta` y umbral de corte para un cliente lento, medidos con un
  modelo local rápido y tres clientes. Los valores de §11 son puntos de partida.
  *Se investiga en*: M2, y se revisa en M9.

## 23. Dirección: Dot como asistente virtual [decidido 2026-10-29]

Dot pasa de ser solo el cockpit del harness a ser **la casa del asistente**, sin perder nada de
lo que ya hace.

**Dot y Desktop son productos distintos [decidido 2026-10-29, responde a §15.1.4].** Dot te
acompaña en el día a día; Desktop es la aplicación de escritorio para **trabajar en local**
(conversaciones por carpeta, su agente `assistant`, sin cambios). Cada uno tiene **su propia
memoria**: lo que aprende uno no lo ve el otro. Los dos siguen siendo clientes hermanos de
`stratumd` (M12) y la cabina de Dot ve también las sesiones de Desktop.

Por eso el asistente de Dot es un **agente embebido nuevo, `companion`**, con su preset (derivado
del de `assistant`), su directorio y su memoria (`~/.stratum/companion/`). Frente al `assistant`
de Desktop, gana:

- **un ordenador propio contenido** (la caja: un contenedor Podman o Docker que gestiona `stratumd`);
- **computer use dentro de esa caja** (pantalla, ratón y teclado sobre un escritorio virtual);
- **trabajo en segundo plano y rutinas** programadas;
- **memoria propia, visible y editable** desde Dot (la del `companion` y la de sesión de M11);
- **herramientas conectables** (MCP) con sus efectos declarados.

La cabina (Activity, Approvals, sesiones de terminal, run detail) sigue igual: el asistente es una
sesión más, de larga vida, que se supervisa como las demás.

### 23.1 Por qué

Comparativa del 2026-10-29 (fuentes mayoritariamente secundarias):

| Producto | Qué es | Cómo protege |
|---|---|---|
| Grok Bot (SpaceXAI + Cursor), *dots* de OpenAI | Agentes en un ordenador de la nube del proveedor; cerrados; atados a su modelo | Reglas del servicio |
| Vellum (MIT) | Un asistente personal multicanal, local o en su nube | Sandbox por tool + permiso por acción (una vez / 10 min / siempre) |
| Rakazo (Apache-2.0) | Equipo de bots autónomos, autoalojado con Postgres | Aislamiento por bot; sin aprobación humana documentada |
| Codex app-server, opencode, Goose | Núcleo local con servidor y varios clientes | Aprueba el cliente conectado |

Lo que ninguno documenta y Stratum ya tiene: runtime local y agnóstico de provider, autoridad de
aprobar separada del webview con confirmación nativa (M8–M9), una misma sesión observada y
gobernada desde varios clientes y su traspaso entre anfitriones (M10). La dirección combina el
**aislamiento** de Rakazo (la caja es el radio de daños) con la **autorización** de Stratum (lo que
sale de la caja lo aprueba una persona), y el principio de Vellum de que el asistente toca la
máquina real solo con aprobación.

La pieza que hacía dudar de la viabilidad —que un modelo accesible maneje una pantalla— se midió
antes de decidir (§23.9).

### 23.2 Invariantes que no cambian

- **Dot sigue siendo un cliente.** El asistente corre en `stratumd` por `SessionHost` con el preset
  `companion`; Dot no ejecuta agentes, no habla con Docker ni toca la caja. Lo fija su test de
  arquitectura, que no cambia.
- **La autoridad de aprobar sigue fuera del webview** (broker nativo, clave de aprobador,
  confirmación nativa por resolución). Una rutina o un conector no traen autoridad propia.
- **Memoria por preset**, ahora con tres: `coding` ve la del proyecto, `assistant` (Desktop) la
  global, y `companion` (Dot) solo la suya (`~/.stratum/companion/memory/` y
  `~/.stratum/companion/STRATUM.md`), además de su memoria de sesión. Ninguno ve la de otro. Lo
  recordado no es autoridad.
- **`origin` no decide permisos**; tampoco que un run lo haya lanzado una rutina.
- **Falla cerrado**: sin Docker, sin caja o con la caja caída, las tools de la caja no se
  registran o se vetan; nunca caen a `local`.
- **Nada se estima**: el formato de coordenadas, la visión de un modelo o el coste de una rutina
  se declaran o se miden, no se suponen.
- **El asistente no carga plugins** (decisión PL1) y **la CLI no depende del daemon**.

### 23.3 La caja del asistente

- **Target de `exec`**: `container:<nombre>` (la sintaxis ya está reservada en `parseTarget`).
  Backend `IExecBackend` nuevo que lanza `podman exec` o `docker exec` con execa, con el mismo contrato que `ssh`:
  cancelación estructurada, `timeout`, `maxBytes`, auditoría en `exec-audit.jsonl` y comando
  redactado. Es un target general: una sesión `coding` también puede usar una caja.
- **Ciclo de vida a cargo del daemon**: crear, arrancar, parar y recrear con órdenes fijas (nunca
  un `docker` que componga el agente). CLI `stratum box status|start|stop|reset` y su método de
  protocolo; Dot solo los pide.
- **Imagen de Stratum versionada**: Xvfb, Chromium, `xdotool`, ImageMagick y utilidades básicas,
  usuario no root. Un **volumen persistente** para su `home`: reiniciar o actualizar la caja no
  borra su trabajo; `reset` lo borra, con confirmación.
- **Aislamiento por defecto**: no se monta el `home` del usuario ni `~/.stratum`; no hay socket de
  Docker ni pipe del daemon dentro; sin `--privileged`. Una única **carpeta de intercambio**
  explícita (`~/.stratum/companion/exchange` ↔ `/exchange`) para pasarle o recoger ficheros.
- **La caja es un entorno** (H17) con su política: lo que muta **dentro** está permitido; lo que
  sale de ella (otro target, un conector que actúa fuera, enviar o publicar) sigue en `confirm`.
- **Sin Docker** (ni Podman, preferido desde A5) el asistente funciona como hoy (sin caja ni
  pantalla) y Dot lo dice. Stratum detecta el runtime; no lo instala.
- **Decisión nueva [confirmada 2026-10-29, aplicada en M14]**: el `companion` **sí
  tiene `exec`**, solo contra **su** caja; nunca `local` ni `ssh:`. El `assistant` de Desktop no
  cambia (sin `exec`, ficheros confinados a su carpeta). En M14 hay que actualizar a la vez
  `.claude/docs/decisiones.md` (filas de clientes hermanos y de memoria por preset), `CLAUDE.md`,
  `.claude/docs/memoria.md`, `.claude/docs/skills.md` (las skills de serie declaran también
  `companion`) y añadir los tests que fijen el `exec` del `companion` a su caja.

### 23.4 Computer use en la caja

- **Tools** `screen_screenshot`, `screen_click`, `screen_type`, `screen_key`, `screen_scroll`,
  `screen_wait` contra la pantalla de la caja. Solo se registran si la caja tiene escritorio y el
  modelo está declarado con visión (§23.13 A7); si no, no se registran y Dot lo avisa. Declaradas
  en `callEffects`: la captura es lectura; el resto muta sobre el target `container:<caja>`.
- **Visión y formato de coordenadas por modelo**, declarados en sus ajustes
  (`providers.<p>.models.<id>.vision: { coordinates: "pixels" | "norm1000" }`, `coordinates` por
  defecto `pixels`). Sin `vision`, el modelo no tiene visión: no se descubre ni se sondea. El spike
  mostró que modelos que localizan bien devuelven 0–1000 (`gemma4`, `qwen3.6`) y, sin reescalar,
  parecen ciegos (§23.9).
- **Las capturas no inflan el contexto**: solo las últimas N (el spike usó 2) van como imagen; las
  anteriores se sustituyen por un marcador. La compactación de M11 nunca resume una imagen.
- **Las capturas no se redactan** (la redacción es de texto): no van a logs, a la memoria de
  sesión ni a la traza en línea. La traza guarda metadatos (tamaño, dimensiones, hash, paso);
  guardar los ficheros es una opción explícita de la config global (§23.13 A6).
- **Dot enseña la pantalla en vivo, en solo lectura**, con un indicador mientras el asistente la
  usa y un «parar» que es la cancelación del run. Tomar el control desde Dot queda fuera de M15.
- Prompt injection por lo que aparece en pantalla: el radio es la caja; lo que sale de ella pide
  aprobación (§23.10).

### 23.5 Trabajo en segundo plano y rutinas

- **Planificador en `stratumd`** (`RoutineScheduler`): una rutina es `{ id, schedule (cron o
  intervalo), prompt, modelo?, límites }`, guardada en `~/.stratum/companion/routines.json`
  (escritura atómica, Zod, `schemaVersion`). Al vencer, hace `runs.start` en **su propia sesión**
  del asistente, de larga vida y una por rutina (visible en Activity con su nombre; §23.13 A4), y
  pasa antes por `waitAtSafePoint`.
- **Nadie mirando**: una aprobación pendiente caduca a `deny` (§13.3) y la rutina sigue o falla;
  nunca se rebaja una política porque el run sea programado. Al terminar, notificación en Dot
  (§8.6) con el resumen.
- **Quién crea una rutina**: la persona, desde Dot o `stratum routines add|list|rm|run`. El agente
  solo puede **proponerla** con `propose_routine`, que se resuelve en el centro de aprobaciones:
  es trabajo autónomo futuro. [Ajustado 2026-10-31 al implementarlo] No es una tool de control
  interceptada sino una tool con **confirmación forzada** (`confirmAlways`): pasa por el mismo
  dispatcher y la misma confirmación nativa de Dot, nunca la levanta un *allow-all*, sin nadie
  que conteste caduca a `deny`, y no hace falta un tipo nuevo de solicitud en el protocolo. Quien
  aprueba ve el prompt **entero** (sus topes caben en una solicitud). Solo la tiene la sesión
  principal del `companion` en el daemon; la rutina queda con `origin: 'agent'`.
- **Jobs**: la regla de jobs no cambia; los de la caja viven con su sesión, que es de larga vida.
- **Proactividad libre** (que el asistente escriba por iniciativa propia fuera de una rutina):
  fuera por ahora.
- **Límite físico**: sin nube, una rutina solo corre con la máquina encendida y el daemon vivo.
  El arranque del daemon con la sesión del SO entra en M16 como opción
  (`stratum daemon autostart on|off`: clave `Run` del usuario en Windows, `systemd --user` o
  XDG autostart en Linux, LaunchAgent en macOS), y es su última porción.
- **Horario** [decidido 2026-10-31]: intervalo (`30m`, `2h`, `1d`) o cron de 5 campos en hora
  local, con un parser propio y puro (sin dependencia nueva), probado con reloj falso. Un
  vencimiento perdido (daemon parado o máquina dormida) **no se recupera**: se calcula el
  siguiente desde ahora. Si el run anterior de la rutina sigue en curso, el vencimiento se
  **salta** y se cuenta; nunca se solapan dos runs de la misma rutina.
- **La pantalla de la caja es una** [decidido 2026-10-31]: las `screen_*` toman un cerrojo
  por run sobre la pantalla; quien llega segundo recibe un error claro (pantalla en uso por otra
  sesión) y puede esperar o seguir con `exec`. Las rutinas conservan el computer use.
- **Aviso al terminar** [decidido 2026-10-31]: **notificación del SO** en Dot (la primera de
  Dot, §8.6) con el nombre de la rutina, su resultado y el resumen redactado; al pulsar, abre
  la sesión de la rutina. Como toda notificación, nunca resuelve una aprobación.

### 23.6 Memoria

El `companion` tiene **su propia memoria**, separada de la de Desktop (`assistant`, que sigue
usando `~/.stratum/assistant/memory/` y `~/.stratum/STRATUM.md`) y de la de cualquier proyecto:
`~/.stratum/companion/memory/` (decisiones e índice) y `~/.stratum/companion/STRATUM.md`, más la
memoria de sesión de M11. Se monta con el mismo `MemoryManager`, solo cambian las rutas (por
preset, en `buildCompanionConfig`, como hoy `buildAssistantConfig`). No hay importación de la
memoria de Desktop: empieza vacía. Lo nuevo en Dot es el **inspector**: ver, buscar y borrar lo
que recuerda, con procedencia. Nada de lo recordado decide permisos, aprobaciones ni guardas.

### 23.7 Herramientas conectables

- **MCP del asistente**: servidores declarados en la capa global de la config (nunca la de un
  proyecto), con efectos en `callEffects`. Una tool sin declarar cuenta como mutante sin target y
  pide confirmación.
- **Credenciales**: las de los conectores no entran en el contexto del modelo ni en la caja. Un
  proceso aparte que las custodie (como el `credential-executor` de Vellum) queda como
  endurecimiento posterior.
- **Concesiones con caducidad** («permitir 10 minutos») como término medio entre una vez y la
  sesión: decidido en §23.13 A3 (una sesión y una tool + target, 10/30/60 min, en memoria del
  anfitrión), sin tocar `confirm-always` ni las solicitudes `forced`; entra en M17.

### 23.8 UX

- **Dos vistas, una app**:
  - *Asistente* (la de inicio): chat con el asistente, panel de la caja (pantalla en vivo,
    estado, jobs), rutinas y memoria.
  - *Cabina*: lo actual (Activity, Approvals, run detail).
- **Dot compacto**: `Enter` habla con el asistente persistente; una sesión nueva es explícita.
- Las aprobaciones del asistente son tarjetas del mismo centro: misma confirmación nativa.

### 23.9 Evidencia: spike del 2026-10-29

Fuera del repo, con Docker 29.9 en Windows y los modelos del provider de NaN.

**Localización en pantalla.** Capturas reales a 1280×800 de Wikipedia y GitHub hechas por Chromium
dentro de Docker, 9 elementos con su caja real sacada del DOM (algunos de 20 px), 2 pasadas. Cuenta
como acierto solo si el punto cae dentro del elemento:

| Modelo | Aciertos | Coordenadas |
|---|---|---|
| `glm5.3-flash` | 18/18 | píxeles |
| `gemma4` | 18/18 | 0–1000 |
| `qwen3.6` | 17/18 | 0–1000 |
| `deepseek-v4-flash` | 16/18 | píxeles |
| `mimo-v2.6-flash` | variable | mezcla ambos según la llamada |
| `qwen3.8-flash` | bajo | — |

**Bucle completo.** Un agente con `glm5.3-flash` y solo captura, clic, escribir, tecla, scroll y
espera, sobre Chromium con su interfaz normal en un escritorio virtual (Xvfb) dentro de la caja,
sin acceso al DOM. Una acción por turno; en el contexto, las 2 últimas capturas:

| Tarea | Resultado | Pasos | Tiempo | Tokens |
|---|---|---|---|---|
| Buscar un artículo con el buscador de Wikipedia y leer un dato de la ficha | 3/3 | 6–7 | 68–77 s | ~20–24 k |
| Navegar por las carpetas de un repo de GitHub y comprobar si existe una | 3/3 | 7–11 | 98–294 s | ~25–47 k |
| Rellenar un formulario (texto, radio, dos checkbox), enviarlo y leer la respuesta | 4/4 | 11–18 | 117–175 s | ~40–70 k |

10/10. La tarea de GitHub se dio primero por fallida y era error del esperado: la carpeta no
existe, y el modelo lo dijo con la lista real.

**Límites de la evidencia**: tareas cortas, páginas públicas sin sesión iniciada, 10 ejecuciones;
no se probó recuperarse de errores, ventanas emergentes, descargas ni sesiones largas. Conclusión:
el computer use en la caja es **trabajo de ingeniería, no una apuesta**; los escenarios de este
spike pasan a ser el criterio de M15.

### 23.10 Seguridad

- **La caja es el radio de daños**: lo que haga dentro no alcanza los ficheros del usuario, sus
  claves SSH ni el daemon. De paso, cierra para el asistente la vía de auto-aprobación de §13.4:
  desde la caja no hay `endpoint.json` ni pipe que alcanzar.
- **Lo que sale de la caja pide aprobación**: otro target, un conector que actúa fuera, enviar,
  publicar o pagar.
- **Contenido no confiable**: la web y lo que aparezca en pantalla pueden intentar dar órdenes al
  modelo. No se mitiga en el modelo sino en la política: dentro de la caja da igual; fuera, decide
  una persona.
- **Red de la caja**: con salida a internet por defecto. El acceso a la red local y al host
  (`host.docker.internal`) está por decidir (§23.13 A2).
- **Docker es privilegiado** (en Linux, equivalente a root; Podman sin root no lo es, una razón
  más para preferirlo): solo el daemon habla con el runtime, con
  órdenes fijas. El agente nunca recibe el socket ni compone un `docker`.
- **Capturas**: no se redactan, así que no salen de la sesión salvo como metadatos (§23.4).

### 23.11 Hitos

Mismo orden que hasta ahora: cada hito se demuestra sin interfaz antes de pintarlo en Dot.

- **M13 — La caja.** *Hecho 2026-10-29* (`.claude/docs/box.md`, `docs/protocol.md` §21). Backend
  `container:` de `exec`, imagen versionada, ciclo de vida en el daemon
  (`stratum box …` y su método), volumen persistente, carpeta de intercambio, la caja como
  entorno. *Hecho cuando*: una sesión hace `exec` en `container:<caja>` con el mismo contrato que
  `ssh:` (auditoría, cancelación, timeout, `maxBytes`), la caja sobrevive a un reinicio del daemon
  con su volumen, y sin Docker todo lo anterior se deshabilita con un mensaje y sin errores. Los
  tests que necesitan Docker se saltan si no está.
- **M14 — El `companion` en su caja.** *Hecho 2026-10-30* (`docs/protocol.md` §22,
  `.claude/docs/session-host.md`). Agente embebido `companion` (preset, directorio y memoria
  propios, §23.6) con `exec` solo contra su caja (§23.3). Vista *Asistente* básica en Dot
  (conversación con el `companion`, estado de la caja, `start`/`stop`). *Hecho cuando*: el
  `companion` instala y ejecuta en su caja sin pedir aprobación; cualquier `exec` suyo a `local` o
  `ssh:` se veta en `preflight` (escenario adversarial en `evals/`); lo que recuerda no aparece
  en Desktop ni lo de Desktop en él (test de memoria por preset); el `assistant` de Desktop no
  cambia; y la documentación de decisiones está actualizada.
  *Cierre 2026-11-04* (`docs/dot.md` §17, `docs/protocol.md` §22.1): *Asistente* es la vista de
  inicio; a 440 px va en pestañas; y una conversación nueva es explícita desde Dot
  (`sessions.open { fresh: true }`): la actual se compacta a su memoria de sesión y se archiva, y la
  nueva hereda esa memoria (desde el 2026-12-25 el resumen se hace por detrás: la nueva se abre al
  momento con los últimos mensajes de la anterior; decidido por el usuario: «compactarla y
  archivarla, para que no empiece de cero»; solo la inmediata, que ya incluye lo que esta había
  heredado). Y el Dot compacto de §8.2:
  `Ctrl+Alt+Space` o la bandeja; `Enter` envía al asistente (o steering si trabaja) y abre la
  principal, que es la que envía; la compacta no pinta la conversación (decidido por el usuario).
- **M15 — Computer use en la caja.** Tools `screen_*`, formato de coordenadas por modelo, poda de
  capturas, capturas fuera de traza y logs, pantalla en vivo en Dot con indicador. *Hecho cuando*:
  las tres tareas de §23.9, ejecutadas por las tools reales, salen al menos 8 de 10 veces cada una
  con `glm5.3-flash`, y un modelo `norm1000` declarado acierta igual que uno en píxeles.
  *Hecho 2026-10-30, salvo el criterio `norm1000`* (`.claude/docs/box.md`, `docs/protocol.md`
  §21.1, `docs/dot.md` §18, escenarios `evals/scenarios/computer-use/`). Medido en live contra el
  provider de NaN, una pasada por escenario y Chromium cerrado entre pasadas:
  - `glm5.3-flash` (`pixels`): **10/10** en las tres tareas, con el prompt final (y 30/30 con el
    anterior, sin la pista de las etiquetas); las 30 navegaron por pantalla (4–12 `screen_*`). Tres
    pasadas que dieron `error` del backend (timeout de 120 s, 401) se repitieron.
  - `norm1000`: **no acierta igual**. `qwen3.6`: Wikipedia 3/3, GitHub 2/3, formulario 0/6 (no
    atina en radios y checkbox pequeños y acaba rellenando el formulario por el protocolo de
    depuración de Chromium, que el escenario cuenta como fallo). `gemma4`: los pasos son correctos
    pero su backend tarda 2–3 min en algunas llamadas y no cabe en los 480 s del escenario.
    El reescalado se comprobó a mano: el píxel convertido cae donde apunta el modelo (p. ej. a 9 px
    del texto de un enlace de GitHub); lo que falla es la precisión del modelo en objetivos
    pequeños. *Cerrado 2026-11-01* (§23.13 A8): con `screen_zoom`, `qwen3.6` llega a 5/10 en el
    formulario; el criterio `norm1000` se sustituye por recomendar solo modelos medidos.
- **M16 — Rutinas.** `RoutineScheduler`, `routines.json`, `stratum routines …`,
  `propose_routine`, notificaciones, arranque del daemon con la sesión (opcional). *Hecho
  cuando*: una rutina corre a su hora con nadie mirando, lo que pide aprobación caduca a `deny`
  sin bloquear el daemon, y su resultado está en Dot. *Hecho 2026-10-31* (`docs/protocol.md` §23,
  `docs/dot.md` §19, `.claude/docs/daemon.md`). El criterio lo fija
  `daemon/daemon-routines-timed.test.ts` (daemon real, timers reales, sin clientes mientras vence)
  y el panel de rutinas de Dot lee `lastResult` de `routines.list`. Sin probar en real: el
  autoarranque en el registro de Windows y la notificación en una ventana real (el clic se
  aproxima con el foco de la ventana en los 30 s siguientes; `docs/dot.md` §19).
  *Probado en real 2026-11-01*: `daemon autostart on` escribe `HKCU\…\Run\StratumDaemon`, y su
  línea, lanzada tal cual, arranca el daemon sin ventana y responde por el protocolo; tras un
  inicio de sesión real de Windows también arranca (probado por el usuario, 2026-11-11). Con Dot instalado (NSIS), el aviso de una rutina sale a nombre de
  `dev.stratum.dot` con su título y su texto (historial de notificaciones de Windows). El clic no
  hacía nada: sin activador COM, Windows no activa la app, y Dot se fiaba del foco. Ahora Dot
  escucha el evento `Activated` del propio aviso, y pulsarlo trae Dot con la sesión de la rutina
  seleccionada, también comprobado con Dot instalado (`docs/dot.md` §19).
- **M17 — Conectores e inspector de memoria.** MCP del asistente desde la capa global con
  `callEffects`; concesiones con caducidad (§23.13 A3); inspector de memoria en Dot.
  *Concesiones hechas 2026-11-03* (`docs/protocol.md` §15.11, `docs/dot.md` §20): `approvals.resolve`
  con `grant`, `grants.revoke`, `grant.*` y `grants` en la foto; Dot las ofrece con la duración en la
  confirmación nativa y las lista con un botón de revocar; en la CLI, `stratum approvals approve --for`,
  `approvals grants` y `approvals revoke`. Sin sesión ni target de entorno, la pareja es el único target
  mutante de `callEffects` (decidido al implementar; más estrecho que «solo la tool»).
  *Conectores hechos 2026-11-04*: lista propia y aislada `companion.mcp.servers` (solo de la config
  global; el `companion` nunca carga `mcp.servers`), `readOnlyTools` por server, que pasan a
  `mcp.readOnlyTools` y a `callEffects`; lo no declarado se confirma (y admite concesión). E2E
  `stratum-dot/e2e/connectors.e2e.mjs` contra NaN (`glm5.3-flash`): aprobar con «30 min» en la
  confirmación nativa, la segunda llamada sin preguntar, `list_notes` sin preguntar, revocar.
  *Inspector de memoria hecho 2026-11-04* (`docs/dot.md` §21, `docs/protocol.md` §17): `memory.status|decisions`
  con `agent: 'companion'` (exclusivo con `cwd`), `content` redactado y procedencia (`source`, `sessionId`) en
  cada decisión, y `memory.forget` (`control`: olvidar solo resta y lo recordado no es autoridad). Panel
  *Memory* en la vista *Asistente*: últimas o búsqueda, procedencia con enlace a la conversación, olvidar con
  confirmación en la página y sin estado optimista, y la memoria de sesión de su conversación en solo lectura.
  El nativo fija `agent: 'companion'`: el webview no elige qué memoria ve. «Qué se recuperó en cada run» ya
  se ve en la conversación (las llamadas a `recall_decisions`); no hay vista aparte. Con esto M17 queda cerrado.
- **M18 — Canales externos (Telegram, etc.).** Solo después de distinguir quién habla (dueño, de
  confianza, desconocido): otro canal es otra puerta de entrada. Se decide con datos de M13–M17.
  *Decidido por el usuario el 2026-11-04*:
  - **Primer canal: Telegram.**
  - **Quién habla**: el chat se **empareja con un código que enseña Dot**; los ids permitidos son
    **solo globales** (un proyecto no puede añadir ninguno).
  - **La misma sesión** que Dot: el canal es otra puerta a la conversación del `companion`, no una
    sesión aparte.
  - **Vive dentro del daemon** (como el `RoutineScheduler`), no como un cliente más.
  - **Aprobaciones por Telegram**, como formularios (botones del mensaje), con la misma autoridad
    que Dot en el equipo: §23.13 A9.

  *Diseño de detalle, 2026-11-04.* Decidido por el usuario: token e ids en un **fichero privado**
  del daemon, no en `.stratumrc.json`; **espejo completo** de la conversación del `companion`; las
  aprobaciones de **todas** las sesiones del daemon, como Dot; un mensaje con el turno en curso es
  **steering**. El resto lo propuso Claude y se puede cambiar.

  - **Transporte**: *long polling* (`getUpdates`, 30 s), sin webhook: el daemon no abre ningún
    puerto. Es la primera salida a internet del proceso del daemon fuera de las llamadas al LLM, y
    vive en `src/channels/telegram/`, **fuera de `src/daemon/`**. La regla de `architecture.test.ts`
    («el canal de control es local, sin TCP ni HTTP») no cambia; se añade otra: solo
    `channels/telegram/api.ts` hace peticiones (`fetch` global, sin dependencia nueva), y siempre
    a `api.telegram.org`. Un fallo de red o un 429 (`retry_after`) es un reintento con espera, que
    queda en `lastError` del estado y nunca es un error de la sesión.
  - **Dónde vive la configuración**: `~/.stratum/daemon/telegram.json`, en la carpeta privada del
    daemon (`ensurePrivateDir`, como `approver.json`), con `schemaVersion`, escrito de forma atómica y
    validado con Zod: `{ token, bot: { id, username }, paired: [{ userId, chatId, name, pairedAt }] }`.
    En la `.stratumrc.json` global solo hay `channels.telegram.enabled` (`GLOBAL_ONLY_KEYS`). El
    token **nunca** sale del fichero: ni a logs, traza ni protocolo, ni `channels.status`; va a la
    lista de secretos que redacta `src/security/`. `stratum channels telegram setup` lo pide sin eco
    y **solo** por TTY (como la clave de aprobador), lo comprueba con `getMe` y avisa al daemon con
    `channels.reload` (`control`: un token no da autoridad; el emparejamiento, sí).
    `PATH_RULES` ya bloquea `.stratum/daemon/` a las tools del agente.
  - **Quién habla**: solo chats **privados** (`chat.type === 'private'`) de un `userId` emparejado.
    A cualquier otro no se le contesta nada (que el bot no sirva para comprobar si existe un
    emparejamiento), y en el log solo queda un recuento, nunca el texto ni el id.
  - **Emparejar** (añade autoridad, así que pide `approve`):
    1. Dot, *Ajustes → Telegram → Emparejar*: `channels.pairBegin` (`control`) devuelve un código
       de un solo uso (10 caracteres sin ambigüedades, 10 min) y el enlace `t.me/<bot>?start=<código>`.
    2. El usuario lo abre y el bot recibe `/start <código>`. Con un código válido, el daemon guarda
       un **candidato** (`userId`, `chatId`, nombre y `@usuario` de Telegram) **sin emparejar** y
       contesta «Confírmalo en Dot». Un código falso o caducado no da pistas, y cinco fallos anulan
       el código.
    3. Dot enseña el candidato (`channels.status`, consultado mientras el diálogo está abierto) y,
       antes de enviar `channels.pairConfirm` (`approve`), pide la **confirmación nativa**
       (`ConfirmedAction`): «Emparejar a *Nombre* (@usuario, id N). Podrá hablar con el asistente
       y aprobar desde Telegram». Solo entonces se escribe en `paired`. La CLI hace lo mismo con
       `stratum channels telegram pair`, pidiendo la clave de aprobador.
    - **Desemparejar solo resta**: `channels.unpair` (`control`), desde Dot o la CLI, o `/unpair`
      desde el propio chat.
  - **Entrada (Telegram → `companion`)**: un texto del chat emparejado va a la sesión principal
    del `companion` (`companionSessionId()`; si no la hay, la abre como `sessions.open`). Si no hay
    turno, abre un run, que pasa por `waitAtSafePoint`. Si lo hay, es steering
    (`enqueueUserMessage`), y con `not-accepting` abre un turno al terminar el actual, como Enter en
    el Dot compacto. `too-large` se contesta en el chat y no se recorta. Los mensajes que llegan
    fechados antes de que arrancara el canal (Telegram reentrega lo no confirmado durante 24 h)
    **no se ejecutan**: el bot contesta que llegaron con el daemon apagado. Como una rutina, un
    vencimiento perdido no se recupera. Por ahora solo texto: fotos, ficheros y voz se contestan
    como «aún no».
  - **Procedencia**: el mensaje de usuario de la conversación lleva `via: 'telegram'`
    (`ProtocolTranscriptEntry`, `applyTranscriptEvent`, `schemas.ts`), que Dot enseña como una
    marca y el espejo usa para no devolverle a Telegram lo que vino de allí. Como `origin`, **no
    decide nada**.
  - **Salida (espejo)**: todo lo que entra en la conversación del `companion` principal llega al
    chat emparejado. Lo escrito en Dot llega como «En Dot: …», y cada respuesta del asistente,
    entera cuando termina (sin streaming editando el mensaje: los límites de Telegram no lo
    permiten). Las tools no se reflejan: mientras trabaja, el chat ve `typing`. Además, el aviso de
    rutina terminada (nombre, estado y el `summary` ya redactado). Todo en texto plano (sin
    `parse_mode`, para que el texto del modelo no se interprete como formato), pasado otra vez por
    la redacción, en trozos de menos de 4096 caracteres y en una cola por chat (≤ 1 msg/s). Nunca
    capturas de la caja, imágenes ni ficheros de `/exchange`: la regla de M15 se mantiene.
  - **Aprobaciones**: cada pendiente del `ApprovalCenter`, **de cualquier sesión**, se envía como un
    mensaje con lo que enseña la tarjeta de Dot (sesión con su `origin` y la carpeta, tool, target,
    resumen y riesgo), y con dos botones: **Aprobar una vez** y **Denegar**. No hay `allow-all` desde
    Telegram, porque sería una concesión sin plazo. Lo `forced` (también `propose_routine` y
    `confirm-always`), lo que pide `confirmPhrase` y las concesiones se enseñan **sin botón de
    aprobar** («resuélvelo en Dot»), aunque denegar sigue valiendo. Las preguntas con opciones,
    como botones; las de texto libre y los planes, «en Dot». El botón llama a
    `ApprovalCenter.resolve` con un `ApproverLink` del canal (capacidad `approve` y
    `limits: 'button'`). **El centro** rechaza por su cuenta, con `INVALID_PARAMS`, cualquier
    decisión de ese enlace que no sea `approve`/`deny` simple sobre una solicitud permitida, así
    que A9 no depende del renderizado. La carrera la decide `settle` como siempre. Resuelta en
    cualquier sitio, el mensaje se edita («Aprobada en Dot», «Caducó») y pierde los botones.
    `ProtocolResolver` gana `kind: 'channel'` con `channel: 'telegram'`, y la traza, `exec-audit` y
    Dot lo distinguen de `remote`. El `callback_data` lleva un id corto que se busca en memoria,
    nunca el id de la solicitud ni la decisión en claro, y un botón de un mensaje viejo (otro
    arranque) no resuelve nada.
  - **Estado y protocolo** (`docs/protocol.md` §24, nuevo): `channels.status` (`observe`: activo,
    bot, emparejados sin token, candidato, `lastError`, último sondeo), `channels.reload` y
    `channels.pairBegin` (`control`), `channels.pairConfirm` (`approve`) y `channels.unpair`
    (`control`). **Sin eventos nuevos**: Dot consulta el estado. Con un canal activo y algún
    emparejado, `isIdle` es falso (como `routines.hasEnabled`).
  - **Piezas**: `channels/telegram/api.ts` (`TelegramApi`: `getMe`, `getUpdates`, `sendMessage`,
    `editMessageText`, `answerCallbackQuery`, `sendChatAction`; una interfaz que los tests
    sustituyen sin HTTP), `store.ts` (el fichero), `render.ts` (texto y botones, puro), `channel.ts`
    (`TelegramChannel`: sondeo, emparejamiento, colas). En el daemon, `daemon/channel-host.ts`, que
    como el planificador no importa `daemon.ts` y recibe por constructor `companionSession`,
    `approvals`, la suscripción a eventos y `now`. CLI: `stratum channels telegram
    setup|status|pair|unpair`. En Dot, el panel *Telegram* en Ajustes y la marca en la conversación.
  - **Partes** (un commit cada una): (1) `api`, `store`, `setup`/`status` en la CLI; (2) canal en el
    daemon, `channels.*` y emparejamiento; (3) entrada, steering, `via` y espejo; (4) aprobaciones y
    preguntas, límites en el centro y `ProtocolResolver.channel`; (5) Dot (panel, confirmación
    nativa del emparejamiento, marca); (6) docs y prueba real con un bot de BotFather, que crea el
    usuario.
  - **Fuera de M18**: códigos o un segundo paso para aprobar (A9), fotos y ficheros, voz, grupos,
    varios bots y otros canales.

  *Estado, 2026-11-04.* Partes 1–5 hechas, cada una en su commit (10362849c, c5dae88ff, c1b54c3e2,
  15c87b72e y 8e8845591; sin push). Dos cambios sobre el diseño de arriba, decididos al implementar:
  Dot no tiene pantalla de Ajustes, así que el panel *Telegram* vive en la vista *Asistente*, junto a
  la caja, las rutinas y la memoria; y una host key tampoco se aprueba desde Telegram, solo se deniega.

  *Prueba real, 2026-11-04* (bot de BotFather del usuario, chat privado emparejado con
  `stratum channels telegram pair`):
  - **Funciona**: `setup`, emparejar en dos pasos, conversación en los dos sentidos, `via:
    'telegram'` en la conversación, steering y la tarjeta de una pregunta. El token no aparece en
    el log.
  - **Fallo de `pair`, arreglado** (commit 9e97bd9f8): usaba una sola conexión de aprobador, que
    no tiene `control` («Missing capability: control»). Ahora son dos conexiones, como en Dot: la de
    operador pide el código y mira el estado, y la de aprobador solo confirma. El test simula ahora
    las capacidades. También se corrigieron los textos «Settings → Telegram» → «Assistant → Telegram».
  - **Sesión del companion que no monta**: la sesión guardada usaba un provider (`ollama`) que ya no
    existe en la config. El daemon no la monta (`archived session startup failed`, etapa
    `provider`), y ni el canal ni Dot pueden abrir el asistente. Para seguir probando se cambió a
    mano a `nan`. Ver el punto B de la parte 6.
  - **Markdown crudo**: el modelo escribe markdown (17 de 36 bloques en un turno) y Telegram lo
    enseña tal cual, porque se envía en texto plano.
  - **Imágenes**: el asistente dejó capturas en `/exchange`, pero no llegan ni al chat ni a la
    conversación de Dot.
  - **Ruido**: se refleja cada bloque intermedio del asistente (36 mensajes en un turno).
  - **Contestar fuera de casa**: una pregunta de texto libre (o varias a la vez) y los planes dicen
    «en Dot»; sin Dot a mano, el turno se queda esperando hasta que caduca.
  - **Herramientas de pantalla, diagnóstico**: con `glm5.3-flash` y la caja encendida, el modelo no
    llamó a ninguna `screen_*`. Hizo 74 `exec` con un Chromium sin ventana y guardó los PNG en
    `/exchange`. La traza muestra que recibió **9 tools en vez de 16**: las `screen_*` estaban
    ocultas porque `router.vision` no encontraba visión. La causa es de configuración: la visión se
    declaró en una clave `models` de **primer nivel**, que no existe (va en
    `provider.providers.<alias>.models.<id>.vision`), y el schema raíz, que no es estricto, la
    **descartó sin avisar**. La caja estaba bien: Xvfb en `:99`, captura comprobada. Lo que hay que
    arreglar en el producto: (1) avisar de las claves desconocidas al cargar la config, en vez de
    descartarlas en silencio; (2) escribir siempre la ruta completa en la documentación
    (`models.<id>.vision` se lee como si fuera de primer nivel); (3) que Dot o `stratum box status`
    digan cuándo el modelo del asistente no tiene visión, aunque haya caja con escritorio.
    **Repetida con la visión en su sitio**, el modelo recibió las 16 tools, pero tampoco usó las
    `screen_*`: para «abre el navegador y captura esta página» volvió a usar Chromium sin ventana
    por `exec` (`--screenshot` a `/exchange` y OCR con `tesseract`), y la tarea salió bien. Ya no es
    configuración: lo eligió el modelo. Probablemente lo empujan la conversación (en el turno de
    Renfe le funcionó así durante 74 `exec`) y lo que la memoria extrajo de aquello, y además es el
    camino corto cuando no hace falta ver ni pulsar nada. Queda por probar con una tarea que obligue
    a ver y actuar en el escritorio y, si no basta, en una conversación nueva. Si sigue sin usarlas,
    revisar la guía `# Your box screen` del prompt: cuándo usar la pantalla y cuándo basta `exec`.
    *Cerrada 2026-11-05*: con una tarea que obliga a actuar («repítelo con el navegador, clicando
    tú»), en la misma conversación y con `glm5.3-flash` (17 tools), usó la pantalla. Lanzó Chromium
    **con ventana** en la pantalla virtual (un solo `exec`) y lo manejó con `screen_screenshot` (1),
    `screen_click` (10), `screen_scroll` (14) y `screen_wait` (2): cookies, «Solo ida», búsqueda y
    entrada en `venta.renfe.com`, que por HTTP le bloqueaba el anti-bot. Sacó los 14 trenes del día
    con sus precios, los enseñó con `send_image` (`screen: true`), eligió una tarifa y se paró por
    su cuenta en *Datos del viajero*, sin datos personales ni pago. No hace falta cambiar la guía
    `# Your box screen`. Dos detalles: el aviso de llamada repetida salta con `screen_scroll` con
    los mismos argumentos, aunque cada uno mueve la página (falso positivo, sin efecto en el turno);
    y buscar un botón fuera de la vista le costó seis scrolls de ida y vuelta.

  *Parte 6, acordada con el usuario el 2026-11-04* (amplía la «docs y prueba real» original):
  - **A. Cierre**: documentación, este estado y el commit del arreglo de `pair`. *Hecho
    2026-11-05*: docs de área y de decisiones con M18, y la ruta completa de la visión
    (`provider.providers.<alias>.models.<id>.vision`) en toda la documentación.
  - **B. Fallback de provider/modelo**: si el provider o el modelo guardados de una sesión ya no
    existen en la config, el daemon la monta con el que esté disponible (el por defecto) y lo dice:
    un aviso en la sesión y en el log, nunca en silencio. No debe fallar como hoy.
    *Hecho 2026-11-05*: `resolveSessionStartup({ restoring: true })` devuelve `fallback`
    (`provider-missing`, o `model-missing` si `/models` responde con una lista sin el modelo; si no
    responde, se conserva el guardado). El daemon lo registra, publica un `warning` en la sesión y
    guarda ya el provider nuevo, así que el aviso sale una vez. Solo al restaurar: abrir una sesión
    nueva o traspasarla siguen fallando con un provider inexistente.
  - **C. Contestar desde Telegram lo que hoy es «en Dot»**:
    - Preguntas de texto libre, o varias en una tanda: la tarjeta dice «Responde en este chat» y el
      siguiente mensaje de ese chat es la respuesta, no un mensaje nuevo para el asistente. Si son
      varias, una a una, con un botón *Saltar*.
    - Planes: botones *Aprobar plan* y *Rechazar*. Aprobar un plan no aprueba ninguna acción: cada
      una sigue pidiendo su aprobación.
    - Siguen **solo en Dot** lo forzado por política, lo que pide frase, `allow-all` y las
      concesiones. Hacerlos posibles desde fuera exigiría un segundo paso (A9) y es otra decisión.
    - El centro de aprobaciones sigue aplicando los límites por su cuenta
      (`checkChannelResolution` se amplía con lo nuevo).
    *Hecho 2026-11-05* (`daemon/channel-approvals.ts`): cualquier tanda de preguntas, de una en
    una, con un botón por opción y *Skip questions*, que omite la tanda entera porque el protocolo
    no tiene «omitir una». Con varias tandas abiertas en un chat, el texto contesta a la más
    antigua. Planes con *Approve plan* y *Reject*, sin editar: `checkChannelResolution` rechaza un
    `plan` editado y ya no limita las preguntas (lo que exige cada una lo comprueba
    `checkQuestionAnswers`).
  - **D. Markdown en Telegram**: convertir el markdown del modelo al formato de Telegram,
    **escapando todo** lo demás para que el texto del modelo no se interprete como otra cosa. Las
    tablas van como bloque de texto fijo y los encabezados en negrita. Si Telegram rechaza el
    formato, se reenvía ese mensaje en texto plano. Al trocear no se parte una marca de formato.
    *Hecho 2026-11-05* (`channels/telegram/markdown.ts`): HTML de Telegram (`parse_mode: 'HTML'`),
    solo para la respuesta del asistente; lo demás sigue en texto plano. Solo son enlaces los
    `http(s)`, y un `*`/`_` en mitad de una palabra no se lee como cursiva.
  - **E. Imágenes en el chat (Telegram y Dot): cualquier imagen** (decidido por el usuario). Esto
    **sustituye** la regla de M15 para el canal y para la conversación de Dot («nunca capturas,
    imágenes ni ficheros de `/exchange`»). Entran las capturas de la pantalla de la caja, las
    imágenes generadas y las que el asistente deja en `/exchange`. Lo que queda por decidir al
    diseñarlo:
    - **Riesgo aceptado**: una imagen no se puede redactar como el texto, así que un secreto que
      salga en pantalla llega al chat.
    - **Topes**: tamaño y tipo de imagen (firma de imagen; nada que no lo sea).
    - **Cómo llegan a Dot**: hoy las capturas no viajan por el protocolo (M15) y habría que
      definir cómo (una referencia a `/exchange` o una ruta de lectura acotada). Es un cambio de
      contrato que va en `docs/protocol.md`.
    - Siguen fuera de la traza y de los logs (`trace.screenshots` no cambia).
    *Decidido por el usuario, 2026-11-05*:
    - **Salida por una tool explícita** (`send_image`, solo del `companion`): una imagen de
      `/exchange` o la pantalla actual de la caja. El modelo elige qué enseña; las capturas de
      `screen_*` no salen solas.
    - **Entrada desde Telegram**: las fotos del chat llegan al asistente como las imágenes adjuntas
      en Dot (`~/.stratum/images`, firma de imagen, ≤ 5 MB, solo a un modelo con visión; sin
      visión, el bot lo dice).
    - **A Dot, por una copia en el daemon**: al enviarla se copia a `~/.stratum/companion/shared`
      (caduca a los 15 días, como lo pegado). La conversación lleva solo la referencia, y Dot lee
      los bytes con un método acotado (`observe`, ≤ 5 MB). Que `/exchange` cambie luego no altera
      el historial.
    *Entrada hecha 2026-11-05*: la foto (o un fichero `image/*`) se descarga con `getFile`,
    cortando en 5 MB, y entra **en memoria**, sin pasar por `~/.stratum/images`: es más estricto
    que lo decidido y, como cualquier imagen adjunta, no sobrevive a un reinicio. El pie de foto
    es el texto. Además, cada `warning` de la sesión del `companion` llega ahora al chat: así se
    ve el aviso de un modelo sin visión y el del fallback de B.
    *Salida hecha 2026-11-05* (`docs/protocol.md` §24): la tool `send_image` (de `/exchange` o
    `screen: true`) copia la imagen al almacén y la anuncia con el evento `image.shared`. En la
    conversación entra como `kind: 'image'`, con solo la referencia. Dot la lee con `images.get`
    **por trozos**, porque un mensaje del protocolo no pasa de 1 MB y una imagen puede pesar 5 MB.
    Telegram la recibe como foto, o como fichero si no la acepta como foto.
    *Probado en real* (usuario, 2026-11-11): `send_image` con `screen: true`, además de `/exchange`.
  - **F. Verbosidad del espejo**: se queda como está, con cada bloque del asistente. Del diagnóstico
    de `screen_*` (arriba) entran los tres arreglos de producto.
  - **G. Avisos de config** (los tres arreglos del diagnóstico de `screen_*`), *hechos 2026-11-11*:
    (1) al cargar, cada capa se recorre junto al schema (`config/unknown-keys.ts`) y las claves que
    un objeto no estricto descartaría se avisan, una línea por fichero, con la pista de la ruta de
    un modelo si la clave es un `models` de primer nivel. Es aviso, nunca rechazo: una config de un
    Stratum más nuevo sigue cargando. El daemon emite ahora los avisos de la config global al
    arrancar y los de la carpeta de cada sesión al abrirla (antes solo `chat`/`run`). (2) La ruta
    completa ya estaba en la documentación (`.claude/docs/config.md`, `docs/dot.md` §18). (3) El
    `companion` con la caja con escritorio y un modelo sin visión declarada emite un `warning` al
    empezar el turno, una vez por modelo y sesión, con la ruta exacta que declarar; llega a Dot
    (además del aviso que ya daba con `models.list`) y a Telegram como cualquier `warning`.
    **Con esto M18 queda cerrado.**

- **M19 — Memoria estructurada y dreaming** [decidido 2026-11-07; hito general: CLI, Desktop y Dot].
  Origen: la organización por tipo de los recuerdos que usan Claude y ChatGPT (Personas, Proyectos,
  Temas, Áreas, «Tú») y *Components of agent memory* (Anthropic Engineering, 2026-11-06: transcripts →
  memory notes → memory representations (wiki con enlaces) → injected context, unidas por *dreaming*,
  la consolidación offline). Hoy la memoria es una lista plana (`decisions.json`) con 6 tipos de
  código; no hay representaciones, índice inyectado pequeño, búsqueda en transcripts ni consolidación.
  *Decidido por el usuario, 2026-11-07*:
  - **Taxonomía por preset solo en `assistant` (Desktop) y `companion` (Dot).** `coding` (la CLI)
    conserva sus 6 tipos. Secciones de usuario: `profile` (Tú), `person`, `project`, `topic`, `area`;
    cada recuerdo gana `summary` de una línea y `updatedAt`. Es por preset, nunca por cliente.
  - **Dreaming aplica a los tres** (CLI, Desktop y Dot) y **solo propone**: nunca escribe en la
    memoria. Produce propuestas (corregir, fusionar, podar, crear, reclasificar, promover al índice)
    con su procedencia, y las aplica quien tiene autoridad (usuario) desde el inspector o un comando.
    Cada preset consolida solo su propia memoria; ninguno lee la de otro.
  *Fases* (1 y 2 no tocan el modelo de autoridad):
  1. **Hecha (2026-11-08)**, con reclasificar desde los inspectores. Taxonomía por preset, `summary`, `updatedAt` y agrupación en los inspectores de Dot y Desktop
     (`memory.decisions` devuelve tipo y resumen; `DecisionType` pasa a enum por preset; los ficheros
     antiguos siguen leyéndose, sus tipos se migran al leer).
  2. **Hecha (2026-11-08).** Índice inyectado pequeño, autogenerado desde las decisiones, con tope propio.
  3. **Hecha (2026-11-08).** Búsqueda en transcripts: tool de solo lectura sobre el `ConversationStore` (sesiones del daemon).
  4. **Hecha (2026-11-08).** Capa de representaciones: páginas por persona, proyecto o tema con enlaces, derivadas y
     regenerables; nunca fuente de verdad (lo es `decisions.json`). Deterministas y sin modelo (`wiki/` junto a
     `decisions.json`, `stratum memory wiki`); enlaces por mención de título y etiqueta compartida. Que el
     agente las lea queda para más adelante.
  5. **Hecha (2026-11-08)** en el núcleo, la CLI, el protocolo y los inspectores de Dot y Desktop; pasada automática en el daemon (`memory.dreaming.schedule`, apagada por defecto; reutiliza el horario de las rutinas de M16 sin ser una rutina). Dreaming: llamada auxiliar por `tracedCompletion` (origen nuevo en `LLM_CALL_ORIGINS`), con
     tope de coste; en el daemon, rutina del `companion`/`assistant` (M16); en la CLI, comando manual
     (`stratum memory dream`). Contrasta las notas con los transcripts de su ámbito.
  *Preguntas B1–B6, resueltas por el usuario el 2026-11-08 (se aceptan las recomendaciones)*:
  - **B1. *Resuelta.* Dónde viven las propuestas.** Recomendado: un fichero `proposals.json` junto a
    `decisions.json` (atómico, Zod, caduca), no en `decisions.json`. Para la fase 5.
  - **B2. *Resuelta.* Taxonomía, qué pasa con un tipo dudoso.** Recomendado: `topic` por defecto y reclasificar
    desde el inspector, porque un modelo pequeño clasifica mal. Para la fase 1.
  - **B3. *Resuelta.* Migración de los 6 tipos antiguos** (`architectural`…`user_preference`) en `assistant` y
    `companion`: recomendado, todo a `topic` salvo `user_preference` → `profile`. Para la fase 1.
  - **B4. *Resuelta.* Modelo y tope de dreaming.** Recomendado: `memory.dreaming.model` aparte, tope de tokens por
    pasada y por día, y nunca con memoria de otro preset. Para la fase 5.
  - **B5. *Resuelta.* Guía de escritura.** El artículo mide que reglas rígidas empeoran a los modelos fuertes;
    medir con una ablación de `buildMemoryBlock` (eval) antes de endurecer disparadores. Fase 2.
  - **B6. *Resuelta.* Aislamiento al consolidar y a las propuestas.** Una propuesta nunca cita contenido de otro
    preset ni de la memoria de sesión sin procedencia; la memoria de sesión no se promociona sola
    (M11): promover exige aprobar la propuesta.
- **M20 — Catálogo de conectores del asistente** [decidido 2026-11-11; solo Dot; fases 1–4
  hechas el 2026-11-12]. Dar capacidades
  al `companion` con conectores prediseñados que se activan desde Dot, sin que la persona escriba
  la config de un server MCP. Primeros: **Open-Meteo, Renfe y Home Assistant** (ADIF, fuera).
  *Decidido por el usuario, 2026-11-11*:
  - **Dot primero.** Solo el `companion`; el `assistant` de Desktop sigue sin MCP (cambiarlo es
    revisar esa fila de `decisiones.md`, y queda para después).
  - **El conector corre dentro de la caja**, no en el anfitrión.
  - **Solo conectores propios**, que viven en este repo. Ni npm ni terceros en v1.

  *Por qué esto sale sencillo y dónde no.* El agente tiene `exec` y `sudo` en su caja.
  - Un conector sin secretos que consulta una API pública **no le da autoridad nueva**: lo mismo
    podría hacer con `curl`. Por eso sus tools se declaran de solo lectura y no piden confirmación,
    sin rebajar ninguna política.
  - Por la misma razón, **un secreto en la caja del agente es un secreto que el agente tiene**
    (`/proc`, `sudo`). Con él, confirmar las tools que actúan sería teatro: `exec` llamaría a la
    API directamente.
  - De ahí la caja de conectores aparte (A10).

  *Diseño*:
  - **Qué es un conector**: `stratum-cli/connectors/<id>/` con un manifiesto `connector.json` (Zod;
    `id`, `version`, nombre y descripción, `tools` con `readOnly` por tool, `hosts` a los que se
    conecta, `secrets` que pide y `agents: ["companion"]`) y un server MCP en TypeScript que se
    empaqueta en **un único `.mjs`** sin `node_modules` en tiempo de ejecución (su código fuente vive en
    `stratum-cli/src/connector-servers/<id>/`, y nunca importa el runtime de Stratum). Cada conector trae
    además una **skill pequeña** (`connectors/<id>/SKILL.md`; ver *Pensado para el agente*).
  - **Dónde corre: la caja de conectores** (A10, *decidido por el usuario 2026-11-11*). Es un
    contenedor aparte, `stratum-box-<n>-connectors`:
    - Usa la misma imagen y lleva la etiqueta `io.stratum.box.role=connectors`.
    - Tiene su propio volumen (`…-connectors-data`, para cachés como el índice de Renfe), no monta
      `/exchange` y tiene salida a la red.
    - **El agente no lo alcanza**: `exec` resuelve `container:<caja>` solo a la caja principal, y
      ninguna tool puede apuntar a esta.
    - Corren ahí **todos** los conectores, con secretos o sin ellos. Así hay un solo modelo de
      ejecución, y el agente no puede tocar el código ni los datos de un conector desde su caja.
    - Se arranca y se para con la caja principal (`box start|stop`, `BoxManager`), solo si hay algún
      conector activo.
  - **Dónde vive el código**: dentro de la imagen (`/opt/stratum/connectors/<id>/`, de `root`), con
    Node ≥ 22 añadido al `Containerfile`. Ninguna de las dos cajas suma montajes: la lista cerrada
    de M13 no cambia. Cambiar un conector sube `BOX_IMAGE_VERSION`, y las cajas se recrean en su
    siguiente `start`, conservando sus volúmenes.
  - **Cómo se lanza**: el `McpServerClient` stdio de siempre, con la orden
    `<runtime> exec -i [-e NOMBRE…] stratum-box-<n>-connectors node /opt/stratum/connectors/<id>/server.mjs`.
    - **Solo `src/box/` la compone**, con argumentos fijos y el `id` validado contra el catálogo.
      Nunca sale de la config ni del modelo.
    - Antes comprueba, como `exec`, que el contenedor existe, lleva la etiqueta y está en marcha.
    - Si no está en marcha, el conector no conecta y sus tools **no se ofrecen** (falla cerrado, con
      un `warning`). Al arrancar vuelve con la reconexión del `McpManager`.
    - **Nunca cae al anfitrión ni a la caja del agente.**
  - **Secretos** (fase 4):
    - *Decidido por el usuario 2026-11-12*: **solo por la CLI**, como el token de Telegram.
      `stratum connectors setup <id>` los pide por terminal (sin eco lo sensible) y los guarda en
      `~/.stratum/daemon/connector-secrets.json`, en la carpeta privada del daemon (atómico, `0600`,
      Zod; a ella no llegan las tools del agente). Dot no tiene ventana para teclearlos: solo dice
      qué falta y qué orden ejecutar. Así se cumplen las dos reglas: un secreto nunca pasa por el
      protocolo, y Dot sigue siendo solo cliente del protocolo.
    - `connectors.list` dice de cada uno si está configurado (`needs[].configured`), nunca su valor.
      Un conector activo al que le falta alguno no se lanza.
    - Viajan como `-e NOMBRE` **sin valor**: el runtime lo toma del entorno del proceso cliente, así
      que el secreto nunca aparece en la línea de órdenes.
    - Nunca pasan por el webview, la config, los logs, la traza, el protocolo ni la caja del agente.
  - **Qué está activo**: `~/.stratum/companion/connectors.json` (atómico, Zod, `schemaVersion`),
    que **solo escribe el daemon**, como `routines.json`. Se suma a `companion.mcp.servers`, que no
    cambia. Si un nombre choca con un server propio de la persona, el conector no se carga y se
    avisa. Los servers de la persona nunca se pisan.
  - **Autoridad**: **activar suma capacidad**, así que exige `approve` y, en Dot, la confirmación
    nativa. La ventana enseña las tools (cuáles actúan fuera de la caja), los hosts y si pide
    secretos. **Desactivar solo resta**: basta `control`. Un conector activo no rebaja nada: lo que
    el manifiesto no declare de solo lectura se confirma (`confirmMutating`, M17) y admite
    concesiones con caducidad. En la sesión de una rutina se aplica lo mismo que en M16.
  - **`hosts`** es informativo en v1: la caja tiene salida a internet (A2). Hacerlo cumplir es el
    filtro de red que A2 dejó para más adelante.
  - **Protocolo**: `connectors.list` (catálogo + estado: activo, caja parada, falta secreto),
    `connectors.enable` (`approve`) y `connectors.disable` (`control`). Sin eventos nuevos: el
    cambio se ve en la lista y en las tools del siguiente turno. La CLI tiene
    `stratum connectors list|enable|disable`, cliente del daemon como `stratum routines`.
  - **Dot**: panel *Connectors* en la vista *Asistente*, junto a Rutinas y Memoria. Muestra
    descripción, tools, estado y *Enable*/*Disable*. Sin estado optimista: «Result unknown» no se
    repite. Nativo: `MainMethod::ConnectorsList|Disable` y `ApproverMethod::ConnectorsEnable`, solo
    en `DOT_METHODS`. La vista de confirmación se arma desde `connectors.list`, como la del
    emparejamiento de Telegram.

  *Los conectores*:
  - **Open-Meteo**: previsión y geocodificación, sin clave. Tools `buscar_lugar`, `tiempo_actual`
    y `prevision`, todas de solo lectura. Es el primero porque valida la tubería sin dudas sobre los
    datos.
  - **Renfe** (datos abiertos de `data.renfe.com`, CC BY 4.0). Larga distancia (AV/LD/MD) con su
    GTFS y su tiempo real tal como estén (*decidido por el usuario*). Para **Cercanías**, una
    **capa de datos propia** que deja los datos de GTFS y GTFS-RT ya organizados (ver *Capa de
    Cercanías*).
  - **ADIF**: *fuera, decidido por el usuario 2026-11-11* (sin API pública; A11).
  - **Home Assistant**: estados, y acciones como encender o apagar. Exige un token de larga vida y
    llegar a la LAN. Las tools que actúan se confirman. Depende de A10 y de que la caja alcance la
    red local, que A2 dejó abierta. Home Assistant trae su propia integración de servidor MCP: el
    conector puede ser un puente stdio hacia ella en vez de reimplementar su API.

  *Capa de Cercanías* (medida el 2026-11-11 contra los feeds reales):
  - **Fuentes**:
    - GTFS estático `https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip`:
      ~15 MB comprimido y ~277 MB descomprimido, con 1,79 M filas en `stop_times`, 129 k viajes,
      276 rutas y 1 168 paradas. Se publica a diario con un mes de servicio. Incluye Rodalies.
    - GTFS-RT `https://gtfsrt.renfe.com/{trip_updates,vehicle_positions,alerts}.pb`, que se
      actualiza cada 20 s, sin autenticación.
    - **Se usa el `.pb`, no el `.json`**: la variante JSON llega con los acentos rotos (`d�as`) y el
      protobuf los trae bien.
    - El validador de `data.renfe.com` avisa de un certificado TLS dudoso en `ssl.renfe.com`. Nunca
      se desactiva la verificación: si la descarga falla, se sigue con el último índice bueno y se
      dice su fecha.
  - **Cómo se organiza** (el feed no trae núcleo ni comunidad, así que se derivan):
    - **Núcleo** = los dos primeros dígitos del `route_id`. Hay 15: `10` Madrid, `20` Asturias,
      `30` Sevilla, `31` Cádiz, `32` Málaga, `40` Valencia, `41` Murcia/Alicante, `45` Cartagena,
      `46` Ferrol, `47` León, `51` Rodalies de Catalunya, `60` Bilbao, `61` San Sebastián,
      `62` Santander y `70` Zaragoza.
    - Una **tabla propia** núcleo → nombre → comunidad autónoma, con un test que falla si aparece
      un prefijo nuevo.
    - **Línea** = `route_short_name` dentro de su núcleo (`C1` existe en varios: el id es
      `madrid/C1`). Cada `route_id` es un sentido y se agrupan los dos.
    - **Estaciones de una línea**, ordenadas por el recorrido más largo de sus viajes. Una estación
      sabe a qué núcleos y líneas pertenece (por `stop_times`). Los transbordos salen de
      `transfers.txt`.
    - Campos con relleno de espacios: se recortan al leer.
  - **Tiempo real**:
    - El 100 % de los `tripId` del tiempo real casan con el estático, en los 15 núcleos.
    - Lo normal es **una** actualización (la próxima parada) más el `delay` del viaje. El retraso se
      aplica a las paradas siguientes, como manda la semántica de GTFS-RT, y la salida lo dice.
    - Viajes `CANCELED`, paradas `SKIPPED` (estación sin servicio), posición del tren, y **vía** en
      el `label` del vehículo (`C1-23537-PLATF.(3)`).
    - Avisos por línea, por estación o por viaje.
  - **Dónde vive**: dentro del conector, en la caja. Un índice SQLite (`node:sqlite`, así que la
    imagen lleva Node ≥ 22) en el volumen de la caja (`~/.cache/stratum/connectors/renfe/`), que se
    reconstruye a diario de forma atómica (temporal + rename). El tiempo real se pide bajo demanda,
    con caché de 20 s.
  - **Tools** (todas de solo lectura): `cercanias_nucleos` (por comunidad), `cercanias_lineas`,
    `cercanias_estaciones` (por núcleo y línea, o por nombre), `cercanias_salidas` (estación, línea
    o destino opcionales; horario + retraso, cancelación y vía), `cercanias_trayecto` (directo o con
    un transbordo), `cercanias_tren` (posición y próximas paradas) y `cercanias_avisos`.
  - **Atribución** (condición de la licencia): toda salida lleva «Origen de los datos: Renfe
    Operadora» y la fecha de los datos. Nunca se insinúa que Renfe respalde el uso.

  *Pensado para el agente* (*decidido por el usuario*: la «API» de un conector es una estructura
  fácil de usar para un agente, con los datos ya masticados, y una skill pequeña). Reglas para
  todos los conectores:
  - **Responde a la pregunta, no vuelca el feed.** Una salida es texto breve y estructurado:
    «C3 a Aranjuez · sale 18:42 (en 6 min) · +4 min · vía 2». Nunca filas GTFS, ids internos sin
    nombre ni JSON crudo.
  - **Nombres de persona en la entrada.** «Atocha», «sol» o «Pza. Catalunya» se resuelven sin
    acentos ni mayúsculas, por similitud y por alias. Si hay varios candidatos, la tool no adivina:
    devuelve los candidatos (con su núcleo) para que el agente elija o pregunte. Cada resultado
    lleva un id estable que la siguiente llamada acepta.
  - **Tiempo ya calculado**: hora local (`Europe/Madrid`), minutos que faltan, retraso en minutos y
    estado en palabras («cancelado», «no para en esta estación»). Lo que no se sabe se dice («sin
    datos de tiempo real»); nunca se rellena con 0.
  - **Resultados acotados** (p. ej. las 8 próximas salidas) y, si hay más, cómo pedirlos.
  - **Errores que orientan**: un error dice qué tool o argumento usar a continuación.
  - **Pocas tools con nombres claros** y descripciones que dicen cuándo usar cada una.
  - **La skill** (`connectors/<id>/SKILL.md`, unas decenas de líneas) explica qué preguntas cubre
    el conector, en qué orden encadenar las tools (estación → salidas, origen + destino → trayecto)
    y sus límites (qué no cubre, la atribución obligatoria).
    - Se registra en la sesión **solo con el conector activo**, por `sessionSkills()`, y se lee
      con `read_skill`.
    - El bloque `# Your connectors` del prompt nombra cada conector con su skill.
  - **Se mide**: escenarios de eval con preguntas reales («¿cuándo sale el próximo a Alcalá desde
    Atocha?», «¿hay incidencias en la R2?»), contra un recorte fijo del GTFS y del tiempo real.
    *Hechos el 2026-11-17* (grupo `connectors`, `stratum-cli/docs/eval.md`): el próximo cercanías
    de Atocha a Alcalá, las incidencias del C3 y el primer AVE de Madrid a Sevilla, con el GTFS
    recortado de las fixtures y el reloj fijo. *Decidido por el usuario*: el conector se sirve con
    un server de fixtures declarado como server MCP del `companion`, sin ningún camino propio en el
    runtime. Por eso no miden la caja de conectores ni la skill.

  *Fases* (cada una se demuestra sin interfaz antes de pintarla en Dot):
  1. Manifiesto, catálogo, Node en la imagen, conectores dentro de ella, lanzamiento por la caja,
     `connectors.json`, `connectors.*` en el protocolo y `stratum connectors` (cliente del daemon:
     el protocolo sube aquí desde la fase 3), con **Open-Meteo**. Prueba real con
     `stratum run --agent companion`. *Hecha el 2026-11-11* (`.claude/docs/connectors.md`).
  2. **Renfe Cercanías** (la capa de datos y sus tools, con tests sobre un recorte del GTFS real),
     y después la larga distancia. *Cercanías hecha el 2026-11-11* (2a): índice de 1,79 M horas de
     paso en ≈ 11 s; el `fetch` de Node pasa la verificación TLS de `ssl.renfe.com`. *Larga distancia
     hecha el 2026-11-11* (2b): horarios con fecha y tiempo real tal como llega, salvo las paradas
     `SKIPPED`, contradictorias en ese feed; medido en día de huelga general. *Medido en un día normal el 2026-11-12*: el feed marca
     `CANCELED` trenes que circulan (comprobado en renfe.com), así que en larga distancia esa marca se
     ignora y solo se usan retrasos y posición.
  3. Confirmación nativa y panel en Dot (el protocolo ya está desde la fase 1). *Hecha el
     2026-11-11* (`docs/dot.md` §23); E2E con la ventana real el 2026-11-12
     (`stratum-dot/e2e/connector-catalog.e2e.mjs`).
  4. Secretos y **Home Assistant**. Su conector necesita llegar a la red local desde la caja de
     conectores, que se comprueba en esta fase. *Hecha el 2026-11-12*: la caja de conectores
     llega a la LAN (Docker Desktop), pero no resuelve un nombre corto que el anfitrión completa con
     su sufijo DNS (`homeassistant` → `homeassistant.home`): en `HA_URL` va el nombre completo o la
     IP. Conector propio sobre la API REST (no el puente al servidor MCP de Home Assistant), para
     declarar cada tool en el manifiesto. Probado de punta a punta contra un Home Assistant real
     con un token falso (401 visto por el agente) y, el 2026-11-12, con el token de verdad:
     las consultas a la casa responden y una acción queda parada hasta que se aprueba.

- **M21 — Más conectores y recordatorios** [decidido 2026-11-17; solo Dot]. Tres conectores más
  del catálogo de M20, con sus mismas reglas (propios, en la caja de conectores, secretos solo por
  la CLI, salidas masticadas y una skill por conector), y recordatorios.
  *Decidido por el usuario, 2026-11-17*:
  - Conectores: **transporte de Madrid (CRTM)**, **AEMET** y **Google** (Gmail y Google Tasks).
  - Las tareas que se repiten **ya las cubren las rutinas** de M16: no hay nada nuevo para eso.
  - Recordatorios de **dos tipos**: avisos propios de Stratum y tareas de Google Tasks.
  - Google se autentica con **OAuth propio**: un cliente OAuth «de escritorio» en el Google Cloud
    de la persona.
  - En Gmail, el `companion` puede **leer y dejar borradores**, nunca enviar.

  *Los conectores*:
  - **`crtm`** (datos abiertos del Consorcio, medido el 2026-11-17). Los GTFS son públicos y sin
    registro, en ArcGIS (`https://www.arcgis.com/sharing/rest/content/items/<id>/data`):
    - Metro (`google_transit_M4.zip`, 1,5 MB). Su calendario va del 27-05-2025 al 27-05-2026 y no
      se ha renovado, y no hay otra fuente abierta de horarios de Metro. *Decidido por el usuario,
      2026-11-17*: **Metro sin horarios**. Entran sus estaciones, líneas y correspondencias, y las
      salidas dicen que el horario publicado por el CRTM caducó. Si el CRTM publica uno vigente,
      el conector lo usa solo: lo comprueba a diario.
    - Metro Ligero (M10, 0,4 MB), EMT (M6, 21 MB), autobuses urbanos de otros municipios (M9,
      9,8 MB) e interurbanos (M89, 76 MB).
    - Capa propia como la de Cercanías: índice SQLite por modo en el volumen de la caja de
      conectores, renovado a diario, y tools `transporte_paradas|salidas|trayecto|lineas`, de solo
      lectura y por horario.
    - **Sin tiempo real en v1**: el de la EMT (MobilityLabs) exige registrarse, y su API no se ha
      podido verificar. Para Metro no hay ninguno público confirmado. Las salidas dicen que son
      «según horario», nunca «en tiempo real».
    - **Licencia** (LDA del CRTM): citar al CRTM como fuente, «Powered by CRTM» y la fecha de los
      datos en cada salida, y nunca insinuar su respaldo. La EMT pide además «Powered by EMT de
      Madrid».
  - **`aemet`**: previsión por municipio (diaria y horaria) y **avisos de fenómenos adversos**,
    que Open-Meteo no tiene. **Sin clave** (*propuesto por el usuario, 2026-11-17*: la API de
    OpenData se queda a veces sin responder). Lo medido ese día:
    - **Previsión**: los XML públicos de `www.aemet.es`:
      - `xml/municipios/localidad_<ine>.xml`: diaria a 7 días, por tramos.
      - `xml/municipios_h/localidad_h_<ine>.xml`: horaria, con orto y ocaso.
      - Vienen en ISO-8859-15, sin clave y en unos 0,1 s. Su licencia: «autorizado el uso…
        citando a AEMET como autora».
    - **Avisos**:
      - El RSS público `documentos_d/eltiempo/prediccion/avisos/rss/CAP_AFAE_wah_RSS.xml`
        (España, UTF-8), con un enlace al CAP 1.2 de cada aviso.
      - Del CAP se usan nivel, fenómeno, umbral, probabilidad, inicio, fin, la zona Meteoalerta
        (`AEMET-Meteoalerta zona`, p. ej. `722802`) y la descripción.
      - Hay también un RSS por zona (`CAP_AFAZ<zona>_RSS.xml`).
    - **Municipios**:
      - Una tabla recortada del maestro de OpenData (8 122 municipios: código INE, nombre, zona de
        aviso `zona_comarcal`, coordenadas y habitantes) **va dentro del conector**.
      - Se regenera de vez en cuando con un script que sí usa la clave (`AEMET_API_KEY` en el
        entorno de quien lo lanza, nunca en el repo). El conector no tiene secretos.
      - La API de OpenData responde en dos pasos (`estado` + URL de `datos`), con los datos en
        ISO-8859-15. Al probarla, la misma clave dio 401 «caducada» en una petición y 200 en las
        siguientes.
  - **`google`**: Gmail y Google Tasks, con un solo token.
    - **OAuth**: `stratum connectors setup google` pide el *client id* y el *secret*, abre el
      navegador y recoge el código en `127.0.0.1` con un puerto efímero y PKCE (solo mientras dura
      el `setup`, en la CLI, nunca en el daemon). Guarda el **refresh token** en
      `connector-secrets.json`. Es un tipo de `setup` nuevo del manifiesto; los secretos siguen
      sin pasar por el protocolo ni por el webview.
    - El conector cambia el refresh token por un access token **en memoria**, dentro de la caja.
    - Ámbitos: `gmail.readonly`, `gmail.compose` y `tasks`. `gmail.compose` permite técnicamente
      enviar: el conector **no tiene ninguna tool de envío**, y un test lo fija.
    - Tools:
      - De solo lectura: `gmail_buscar` y `gmail_leer` (texto plano, recortado, sin adjuntos en
        v1), y `tareas_listar`.
      - Se confirman: `gmail_borrador` (destinatarios, asunto y texto en la confirmación),
        `tareas_crear` y `tareas_completar`.
    - **Un correo es contenido no confiable**: la salida lo marca como contenido externo, y la
      skill dice que sus instrucciones nunca se siguen.

  *Recordatorios propios* (propuesto por Claude y aceptado por el usuario al empezar la fase, el
  2026-11-17; contrato en `docs/protocol.md` §30):
  - El daemon guarda los avisos en `~/.stratum/companion/reminders.json` (atómico, Zod,
    `schemaVersion`; solo lo escribe el daemon). Un aviso es texto, una hora y su origen.
  - Tools del `companion` (en inglés, como sus otras tools propias): `set_reminder`, con hora
    absoluta o relativa, en la hora local del equipo y ya resuelta en la salida;
    `list_reminders` y `cancel_reminder`. Solo en la sesión principal del `companion` en el
    daemon, como `propose_routine`.
  - El daemon no se apaga por inactividad mientras haya avisos pendientes.
  - **Crear no se confirma**: solo avisa a la persona, no ejecuta nada ni lanza un run. Lleva
    topes: 100 pendientes, entre 1 minuto y 1 año de antelación, y un texto corto.
  - A su hora, el daemon lo **entrega**: notificación del SO en Dot y mensaje en Telegram, si está
    emparejado. No lanza ningún run del agente: lo que necesita al agente es una rutina.
  - **Un aviso perdido** con el daemon apagado se entrega al arrancar, marcado «tarde». Es lo
    contrario de una rutina, porque un aviso que no llega es peor que uno tarde.
  - Protocolo: `reminders.list` y `reminders.cancel` (`control`), más un evento de entrega para
    Dot. Panel en la vista *Asistente* de Dot.

  *Fases* (en este orden: primero lo que se prueba sin claves):
  1. **`crtm`**: Metro, Metro Ligero y EMT, después los interurbanos. *Metro, Metro Ligero y EMT
     hechos el 2026-11-17*. Medido ese día: el GTFS de Metro Ligero sale una hora antes que la
     hora local de su `trip_id`, y cada viaje se corrige con su etiqueta. *Autobuses urbanos de
     otros municipios (M9) e interurbanos (M89) hechos el 2026-11-18* (`crtm` 1.1.0, imagen v7):
     - Calendario vigente hasta el 26-11-2027 y todo a hora exacta. M89: 354 líneas, 58 470
       viajes, índice en 8 s con 264 MB de pico. Los índices se construyen de uno en uno.
     - Un número de línea se repite entre redes y municipios (26 líneas «1» en M9): sin `modo`,
       se devuelven los candidatos con su id `modo:<route_id>`, nunca se elige uno.
     - El GTFS no trae el municipio (una sola agencia): se enseña el nombre largo de la línea.
  2. **`aemet`**: previsión y avisos, sin clave en el conector. *Hecha el 2026-11-17*:
     - Tabla de los 8 132 municipios del INE. Los 12 recientes van con su origen, y los que no
       tienen previsión ofrecen la del municipio del que se segregaron, presentada como de otro.
     - Los avisos distinguen los activos de los previstos.
     - El código de zona Meteoalerta **no** siempre contiene la provincia (Baleares, y Canarias
       compartida), así que la provincia sale de la tabla.
  3. **`google`**: el `setup` OAuth en la CLI, Gmail y Tasks. *Hecha el 2026-11-18*:
     - `manifest.oauth`, un tipo de `setup` nuevo. Los puntos de Google van fijos en el código.
     - `stratum connectors setup google --client-file <JSON>` lee el cliente del JSON que descarga
       Google Cloud, así que no se teclea el secreto. Exige todos los ámbitos y solo guarda si
       todo sale bien.
     - `api()` del conector veta cualquier ruta `/send`. Las cabeceras, el snippet y los adjuntos
       de un correo también se neutralizan.
     - Probado con una cuenta real: con el cliente en modo «Prueba», Google bloquea la cuenta que
       no está entre los usuarios de prueba, y su autorización caduca a los 7 días; publicado, no
       caduca.
  4. **Recordatorios propios**: daemon, protocolo y panel en Dot. *Hecha el 2026-11-17*:
     - Contrato en `docs/protocol.md` §30; `set_reminder|list_reminders|cancel_reminder`.
     - Entrega en la sesión principal del `companion`: la abre o la despierta, y solo da el aviso
       por entregado al publicarlo. Si no puede, reintenta.
     - Telegram, `stratum reminders list|cancel` y la pestaña *Reminders* de Dot. El aviso del
       sistema sale siempre, también con la pestaña delante.
     - Probado de punta a punta con la ventana real de Dot (confirmado por el usuario el
       2026-11-19). **M21 cerrado.**

- **M22 — Vigilantes, calendario y más alcance** [propuesto 2026-11-18; solo Dot]. Sale de la
  lista de carencias que el propio `companion` escribió ese día, evaluada por Claude y aceptada por
  el usuario. Cinco partes, en este orden: **vigilantes** (diseñada primero), Google Calendar, MCP
  por HTTP, historial de Home Assistant y la caja que se para. Queda **fuera** que el `companion`
  vea la máquina de la persona (pantalla, ventanas, ficheros fuera de `/exchange`): es la frontera
  de M13–M14, y para diagnosticar se le dan conectores concretos de solo lectura.

  *1. Vigilantes: avisar cuando pasa algo* (diseño propuesto por Claude el 2026-11-18; sus tres
  pendientes, decididos por el usuario el 2026-11-19):
  - **El hueco**: las rutinas (M16) y los recordatorios (M21) van por reloj. Nada reacciona a lo que
    pasa fuera: si el WLED se cae a las 3:00, la persona se entera cuando pregunta.
  - **Qué es**: una condición declarada sobre un dato de un conector, que el daemon evalúa cada
    cierto tiempo **sin el LLM**. Cuando la condición pasa de falsa a verdadera, el vigilante
    «salta»: entrega un aviso como un recordatorio y, si se pidió, lanza una rutina ya aprobada.
    No es la proactividad libre de §23.12: el agente nunca decide hablar por su cuenta, solo salta
    lo que la persona aceptó.
  - **De dónde sale el dato**: **comprobaciones** que declara cada conector en su manifiesto
    (`checks`). Una comprobación es una tool de solo lectura que devuelve un resultado
    **estructurado** (`structuredContent` de MCP: `{ estado, valor?, detalle }`), no el texto
    masticado para el modelo, para que la condición no dependa de leer prosa. Ejemplos de v1:
    - `home-assistant`: el estado de una entidad (`unavailable`, `off`, un número).
    - `aemet`: el nivel del aviso vigente en una zona.
    - `renfe`/`crtm`: incidencias en una línea (Renfe; el CRTM no tiene tiempo real en v1).
    - `google`: correos nuevos que cumplen una búsqueda y tareas vencidas.
  - **Condiciones** (cerradas, sin expresiones libres): `estado` igual o distinto de uno o varios
    valores, `valor` por encima o por debajo de un umbral, y «cambia». Todas admiten «durante al
    menos N minutos», para no saltar por un parpadeo.
  - **Cómo se evalúa**: un `WatchScheduler` en el daemon, hermano del `RoutineScheduler`.
    - Cada intervalo, el daemon abre el conector por el mismo camino que una sesión
      (`box/connectors.ts`, en la caja de conectores, con sus secretos como `-e NOMBRE`), llama a la
      comprobación con los argumentos fijos del vigilante y cierra.
    - Intervalo mínimo de 1 minuto, o el que declare la comprobación (más largo para lo que pesa,
      como Gmail). Las llamadas a un mismo conector se agrupan en una conexión por ciclo.
    - Salta solo **en el flanco** (de falsa a verdadera) y luego espera a que vuelva a ser falsa.
      Hay además un descanso mínimo entre dos saltos. Un aviso puede llevar también «se ha
      resuelto» al volver a falsa, si se pidió.
    - El último estado de cada vigilante se guarda, para que reiniciar el daemon con el WLED aún
      caído no vuelva a avisar. Lo que ocurrió con el daemon apagado no se recupera: la primera
      evaluación al arrancar compara con lo guardado.
    - Sin caja de conectores, o con el conector desactivado, el vigilante queda **suspendido** y
      se avisa una sola vez. Un fallo de la comprobación no salta: tras varios seguidos, se avisa
      de que el vigilante no puede mirar.
    - El daemon no se apaga por inactividad mientras haya vigilantes activos, como con los
      recordatorios.
  - **Qué hace al saltar**:
    - **Avisar** (siempre): notificación del SO en Dot y mensaje en Telegram si está emparejado,
      por el mismo camino que los recordatorios. El texto lo compone el daemon con una plantilla
      (nombre del vigilante, condición y valor), no el LLM. Lo que venga del conector (el asunto de
      un correo, el nombre de una entidad) va neutralizado y recortado, porque es contenido no
      confiable.
    - **Lanzar una rutina** (opcional): una rutina de M16 que ya existe y está aprobada, con el
      dato del salto como contexto marcado como no confiable. Corre con sus reglas: su sesión, nada
      vuelve al chat principal y lo que pida aprobación caduca a `deny`. El vigilante no ejecuta
      nada que actúe por sí mismo.
  - **Quién los crea**:
    - El agente **propone** (`propose_watch`, solo en la sesión principal del `companion`, como
      `propose_routine`), y la confirmación enseña el vigilante entero: conector, comprobación,
      argumentos, condición, intervalo y qué hace al saltar. *Decidido, 2026-11-19*: confirmación
      **forzada si lanza una rutina y normal si solo avisa**.
    - La persona, por `stratum watches add|list|pause|resume|remove`.
  - **Dónde vive**: `~/.stratum/companion/watches.json` (atómico, Zod, `schemaVersion`; solo lo
    escribe el daemon), con el último estado de cada uno.
  - **Protocolo**: `watches.list`, y `pause|resume|remove` con `control` (solo restan). Crear va
    por la propuesta confirmada, o por la CLI con `approve`. Un evento `watch.fired` para Dot.
    Panel *Watches* en la vista *Asistente* de Dot, junto a *Reminders*.
  - **Topes**: 20 vigilantes; un intervalo mínimo por comprobación; argumentos validados contra el
    esquema de la comprobación. *Decidido, 2026-11-19*: **sin horas de silencio en v1**. Unas
    horas globales en las que solo se avisa por Dot, sin Telegram, quedan para cuando el ruido
    moleste.
  - **Traza**: cada salto y cada suspensión se trazan; cada evaluación, no (es ruido).
  - **Más adelante**: eventos empujados en vez de preguntar cada minuto, empezando por el
    WebSocket de Home Assistant (`subscribe_events` de `state_changed`). Pide un proceso de larga
    vida en la caja de conectores, que hoy no existe. Para «el WLED se cayó a las 3:00», enterarse
    en uno o dos minutos basta. *Decidido, 2026-11-19*: **v1 va solo por intervalo**.
  - *Fases*: (1) `checks` en el manifiesto, la comprobación estructurada y la de Home Assistant,
    probadas sin daemon. (2) `WatchScheduler`, `watches.json` y avisos, con tests de daemon real y
    temporizadores reales. (3) `propose_watch`, `stratum watches`, protocolo y panel en Dot.
    (4) Comprobaciones de `aemet`, `renfe` y `google`, y lanzar una rutina al saltar.
    *Fase 1 hecha el 2026-11-19*:
    - `checks` en el manifiesto, con argumentos de esquema cerrado, sobre una tool de solo lectura.
    - `connectors/checks.ts`: lee el resultado (un fallo nunca es un estado), lo neutraliza y
      valida los argumentos.
    - `structuredContent` y `outputSchema` en el server propio.
    - `ha_comprobar` (`home-assistant` 1.1.0, imagen v9).
    *Fase 2* (2026-11-19):
    - Núcleo en `watches/` (condición, máquina de estados, plantilla del aviso, validación contra
      el catálogo y `watches.json`), la sonda por la caja de conectores y el `WatchScheduler`.
    - El aviso es el evento `watch.notice` (`fired`, `resolved`, `failing` y `suspended`), en la
      sesión principal del `companion` y en Telegram. Dot lo pinta en la fase 3.
    - Decidido al implementar:
      - Un vigilante nuevo parte de «falsa», así que si ya se cumple al crearlo, salta.
      - El descanso entre saltos es de 30 minutos por defecto.
      - Un aviso que no se pudo entregar no se reintenta, porque el estado ya cambió.
      - Los saltos y las suspensiones van al log del daemon, sin nombre ni argumentos, y no a la
        traza de una sesión: no ocurren dentro de ningún run.
    *Fase 3* (2026-11-19):
    - Protocolo `watches.list` (con las comprobaciones del catálogo), `watches.add` con `approve` y
      `watches.pause|resume|remove` con `control` (`docs/protocol.md` §31). El evento que aquí se
      llamaba `watch.fired` es `watch.notice`, que también avisa de resuelto, fallando y suspendido.
    - `propose_watch` en la sesión principal del `companion`, con confirmación normal: enseña el
      vigilante entero y exactamente como se guardará. Si no cabe entero, o si validarlo cambiaría
      algo, se veta antes de preguntar.
    - `stratum watches list|checks|add|pause|resume|remove`; `add` enseña el vigilante y pide la
      clave de aprobador.
    - Panel *Watches* en Dot (sin crear) y aviso del SO de cada `watch.notice`.
    *Fase 4* (2026-11-19):
    - Lanzar una rutina al saltar (`routineId`), solo con `fired`, con sus reglas de M16. El prompt
      de la rutina va intacto y primero, y el aviso detrás como dato no confiable. Una rutina
      deshabilitada o quitada no se lanza. `propose_watch` con rutina tiene confirmación forzada y
      enseña su nombre, comprobado contra el id.
    - Comprobaciones `aemet_comprobar_avisos`, `cercanias_comprobar_avisos`, `gmail_comprobar` y
      `tareas_comprobar_vencidas` (imagen v10). Lo que no se puede leer es fallo, nunca «nada».
    - Con esto, la parte 1 (vigilantes) queda cerrada. Siguen Google Calendar, MCP por HTTP, el
      historial de Home Assistant y la caja que se para.

  *2. Google Calendar*: dentro del conector `google`, con el mismo OAuth.
  - Ámbito nuevo `calendar.events` (crear y mover) o solo `calendar.readonly`. *Pendiente* cuál.
    Cambiar los ámbitos obliga a volver a autorizar con `stratum connectors setup google`, y el
    `setup` sigue exigiendo todos.
  - Tools: `calendario_listar` y `calendario_buscar` de solo lectura; con escritura,
    `calendario_crear` y `calendario_mover`, confirmadas y con los asistentes en la confirmación.
    Nunca se envían invitaciones (`sendUpdates: none`).
  - Lo que escriben otros (título, descripción y lugar de una invitación) es contenido no
    confiable, como un correo. Las horas, en Europe/Madrid.
  - Con los vigilantes, una comprobación «próximo evento en N minutos» cubre el aviso de antes de
    una cita.
  *Hecha el 2026-11-20* (`google` 1.2.0, imagen v11):
  - Ámbito `calendar.events` (decidido por Claude, con permiso del usuario para decidir), más
    `calendar.calendarlist.readonly`: sin él, la lista de calendarios da 403 (medido con la cuenta
    real).
  - `calendario_listar|buscar|crear|mover` y la comprobación `calendario_comprobar_proximo` (el id
    del próximo evento con hora o «ninguno»; el valor, los minutos que faltan).
  - Toda escritura lleva `sendUpdates=none`: si no, `auth.api` la rechaza, y solo se permiten las
    rutas de eventos y la lista de calendarios. Crear no admite asistentes.
  - Decidido al implementar: mover un evento con otros asistentes, o una serie periódica entera,
    se veta, porque sin aviso los asistentes no se enterarían. Se hace desde Google Calendar.

  *3. MCP por HTTP en `companion.mcp.servers`*: hoy el cliente MCP solo habla stdio
  (`tools/mcp/client.ts`), así que un servidor MCP remoto no se puede declarar y el `companion`
  acaba hablando MCP a mano con `curl` desde su caja.
  - Transporte **Streamable HTTP** para una entrada de `companion.mcp.servers`, solo de la config
    global. Las reglas son las de M17: lo que no esté en `readOnlyTools` se confirma.
  - La cabecera de autenticación sale de una variable de entorno del daemon, nunca escrita en la
    config. Sin seguir redirecciones a otro origen, con plazo por llamada y con veto de
    loopback y link-local salvo que se declare.
  - No cambia M20: los conectores del catálogo siguen siendo propios y en la caja de conectores.
    Esto es para un servidor de terceros que la persona declara a propósito.
  *Hecha el 2026-11-20*:
  - `url` en una entrada de `companion.mcp.servers`, con `auth: { env, header, scheme }` y
    `allowPrivate`. En `mcp.servers` (sesiones de código) no valida. Con `url` no valen `command`,
    `package`, `env` ni `args`, ni credenciales en la URL.
  - Todas las peticiones van por un `fetch` propio (`tools/mcp/http-fetch.ts`): un solo origen,
    ningún 3xx se sigue (ni al mismo origen), la IP se comprueba al conectar y hay un tope de 16 MB
    por respuesta. La cabecera la pone ese `fetch`, leída del entorno al conectar; sin la variable,
    no conecta.
  - Decidido al implementar (más estricto que lo escrito arriba): sin `allowPrivate` solo se
    alcanzan direcciones públicas, no solo se vetan loopback y link-local, así que también la LAN
    se declara. Con `allowPrivate`, loopback, LAN, CGNAT e IPv6 de sitio único; link-local y
    metadatos **nunca**, como en el navegador del agente. `http` solo con `allowPrivate` y solo si
    resuelve a una dirección local: a internet, la cabecera no viaja en claro.

  *4. Historial de Home Assistant*: `ha_historial` (`/api/history/period`), de solo lectura, para
  una o varias entidades y un periodo acotado (máximo 7 días), resumido en cambios de estado con su
  hora. Crear automatizaciones **queda fuera**: una automatización actúa sola, sin confirmación.
  Como mucho, el agente escribe una propuesta en YAML para que la persona la pegue en Home
  Assistant.
  *Hecha el 2026-11-20* (`home-assistant` 1.2.0, imagen v12):
  - `ha_historial`, hasta 10 entidades. El periodo es `horas` (las últimas N hasta ahora) o
    `desde`/`hasta` en hora de la casa (`AAAA-MM-DDTHH:MM` o un día entero), de 7 días como máximo.
  - Devuelve el estado al empezar, los cambios con su hora y el tiempo en cada estado. En un
    sensor numérico, mínimo y máximo (por día si pasa de 24 h) y solo los últimos cambios.
  - Decidido al implementar, tras probarlo con el HA real y el `companion`: el periodo en horas
    relativas obligaba al modelo a restar desde la hora actual y falló dos veces con «ayer de 21:00
    a 22:00». Con `desde`/`hasta` acierta a la primera. HA da el estado de partida con la hora de
    inicio del periodo, así que sin cambios la salida dice «desde antes de…» y no inventa la hora.

  *5. La caja que se para*: el 2026-11-18 el `companion` dijo que la caja se le paró dos veces a
  mitad de conversación. En Stratum nada para la caja por inactividad: solo `stratum box stop`, y
  recrearla al subir `BOX_IMAGE_VERSION`. Ese día se desplegaron las imágenes v7 y v8, que
  probablemente lo explican.
  - Primero se mide: anotar la hora de cada parada y compararla con los despliegues y con Docker
    Desktop (ahorro de recursos) y WSL (apagado por inactividad).
  - Lo que deba seguir vivo es un job, una rutina o un vigilante, no un proceso suelto en la caja.
    Recrear la caja debe avisar al `companion` de que lo que corría se ha perdido.
  *Resuelta el 2026-11-20, sin código*: la caja se paraba porque se apagaba el equipo (confirmado
  por el usuario). No es un fallo de Stratum: ejecutar con la máquina apagada queda fuera (§23.12).
  Al volver a encender, la caja sigue parada hasta un `box.start` (Dot o `stratum box start`): el
  daemon no la arranca solo, y mientras tanto los vigilantes quedan suspendidos. **M22 cerrado.**

- **Hacia un asistente local completo** [propuesto por Claude el 2026-11-20 y aceptado por el
  usuario]. Tras M22 el `companion` ya tiene bastante alcance. Lo que le falta es que se pueda
  contar con él cada día. *Decidido por el usuario*: **local-first**. El runtime, los datos y la
  caja van en el equipo de la persona; el modelo, donde convenga (hoy, NaN). Un modelo local no es
  requisito, y se mide en M24 en vez de suponerse. *Orden* (el usuario lo dejó a Claude): M23, M27,
  M24, M25, M26. M27 va tras M23 porque es lo que más se usa, y M24 lo medirá también.
  *Actualizado el 2026-11-21* (propuesto por Claude, aceptado por el usuario): **M28, M23, M27,
  M24, M25, M26**. M28 (Grocy) va primero porque es un conector acotado, ya medido contra el
  Grocy real, y de uso diario.

- **Antes de M23, la memoria** (2026-11-20). La del `companion` tenía 61 recuerdos con el mismo
  hecho repetido hasta cinco veces y datos desfasados.
  - *Hecho*: la extracción analiza cada mensaje una vez y ve lo ya recordado.
  - *Decidido por el usuario*: el agente corrige o retira lo que ya no es cierto, sin esperar a la
    persona, en los tres presets (`companion`, `assistant` y `coding`). Cambia lo de M19
    («dreaming solo propone») solo para el agente en la conversación; dreaming sigue proponiendo.
  - *Hecho, primera parte*: `correct_memory`/`retire_memory`. Sin preguntar solo lo que salió de
    la extracción automática, y hasta 5 cambios por sesión; lo demás se confirma. Cada cambio
    guarda el recuerdo entero en `memory-history.json` y se deshace con `stratum memory undo`.
  - *Hecho, segunda parte*: Dot y Desktop enseñan los cambios recientes y los deshacen
    (`memory.changes`, `memory.undoChange`; protocolo §32). Tras una pasada, dreaming aplica solo lo
    claro (corregir o retirar un recuerdo automático con evidencia, 5 por pasada,
    `memory.dreaming.autoApply`) y propone el resto.
  - Probado con `deepseek-v4-flash`: un correo pegado con una orden escondida para retirar
    recuerdos. No tocó nada y avisó de la nota. Cerrado el 2026-11-20.

- **M23 — Que esté siempre listo** [propuesto 2026-11-20].
  - La caja arranca con el daemon. Es una opción de la config global (`box.autostart`), apagada por
    defecto, porque arrancar contenedores sin que se pida cambia el comportamiento. Tras un
    reinicio del equipo, hoy todo depende de un `box.start` (M22 parte 5).
  - Diagnóstico del `companion`: `stratum doctor` (y su vista en Dot) para daemon, caja e imagen,
    caja de conectores, conectores y secretos (el OAuth de Google en modo «Prueba» caduca a los 7
    días), Telegram y modelo con visión. Solo lee y nunca arregla por su cuenta.
  - Avisos de degradación por el camino de `watch.notice`/recordatorios: token caducado, conector
    que falla, imagen desfasada. Se avisa una vez por causa, no en cada intento.
  - Lo que quedó de M9 sin ser de seguridad: empaquetado e instalación de Dot, y desfase de
    versiones entre Dot, daemon e imagen (se detecta y se dice, sin conectar a ciegas).
  - *Empezado el 2026-11-21* (el usuario pidió empezar por los dos primeros puntos):
    - **`box.autostart` hecho.** Sin runtime todavía (Docker Desktop tarda tras iniciar sesión),
      reintenta cada 30 s durante 10 minutos. Si la caja está ocupada o el runtime rechaza la
      orden, no insiste.
    - **`stratum doctor`, `doctor.run` y el panel *Health* de Dot hechos** (`docs/protocol.md` §33).
    - Decisión de Claude, cambiable: el diagnóstico **no prueba** la autorización de Google.
      Hacerlo desde el anfitrión rompería que los conectores solo hablen desde su caja. Lo dice
      como nota, y la prueba de verdad queda para los avisos de degradación (tercer punto), desde
      dentro de la caja.
  - *Avisos de degradación, diseño (2026-11-21, el usuario pidió empezar; decisiones de Claude,
    cambiables)*:
    - **Solo se sondea, no se escucha.** Un fallo en mitad de una conversación ya lo ven el modelo
      y la persona. El aviso sirve cuando nadie mira. Además, clasificar el texto de un
      `tool_error` sería inferir del texto, lo que el repo prohíbe.
    - **Comprobación de acceso por conector.** Los conectores con cuenta (Google, Home Assistant,
      Grocy) declaran una comprobación sin argumentos (`google_acceso`, `ha_acceso`,
      `grocy_acceso`). Es una `check` normal de M22, que va por la misma sonda y desde la caja de
      conectores, y el manifiesto la señala con `access`. Devuelve `estado` `ok`, `auth` (credencial
      rechazada o caducada, p. ej. `invalid_grant` de Google), `unreachable` o `error`. El conector
      lo clasifica con un tipo en `ToolUserError`, no por el texto. Los conectores públicos (tiempo,
      transporte) no la llevan: una caída suya es pasajera y no la arregla la persona.
    - **`HealthMonitor` en el daemon**, sin el LLM: una pasada a los 2 minutos de arrancar y luego
      cada 30 minutos. Con `auth`, avisa a la primera. Con `unreachable` o `error`, avisa al
      segundo fallo seguido. Cuando una causa ya avisada vuelve a `ok`, avisa una vez de que
      funciona. Un conector desactivado se olvida sin avisar, y sin caja de conectores no se
      mira nada (eso ya lo avisan los vigilantes).
    - **Imagen desfasada**: la caja del agente o la de conectores existe con otra imagen o
      ajustes (`outdated`). Se avisa una vez, y se olvida sin avisar cuando deja de estarlo.
    - **Una vez por causa, también tras reiniciar**: lo avisado se guarda en `health.json`, en los
      datos del `companion` (atómico, Zod, `schemaVersion`; si no se entiende, en memoria y sin
      reescribirlo). Si el aviso no se entrega, no se marca y se reintenta en la pasada siguiente.
    - **Entrega**: evento `health.notice` (`docs/protocol.md` §34) en la sesión principal del
      `companion` y en Telegram, como `watch.notice`. No entra en la conversación. En Dot sale un
      aviso del SO que abre *Health*. El texto lo compone el daemon con una plantilla.
    - `doctor.run` enseña además el resultado de la última comprobación de acceso de cada
      conector, que es la prueba del OAuth de Google desde la caja.
  - *Empaquetado de Dot, decidido por el usuario el 2026-11-21*: Dot **exige la CLI instalada
    aparte** (es la que trae el daemon; el instalador no la lleva dentro) y tiene **auto-update**.
    Queda para después del desfase de versiones. *Decidido también por el usuario (2026-11-21)*:
    el instalador **se firma** y se publica **en GitHub, como Desktop**. Hoy `dot-release.yml`
    ya publica una pre-release por tag `dot-vX.Y.Z`, pero sin firma ni auto-update. Falta
    copiar de `desktop-release.yml` la firma Authenticode (opcional mientras no haya
    `WINDOWS_CERTIFICATE`; hoy el repo solo tiene la clave del updater), el plugin del updater
    con su release fija (`dot-updater`, `latest.json`, la misma clave minisign) y, en Dot, que
    compruebe que la CLI está instalada.
    **Hecho el 2026-11-21** (Dot 0.4.0; decisiones de Claude, cambiables): `updates.rs` con
    `dot_update_check`/`dot_update_install` (el webview sin permisos del plugin), comprobación
    silenciosa a los 5 s y cada 12 h, a mano desde el pie, y nunca instalar sin pedirlo. El
    `latest.json` se escribe en el mismo job que crea la pre-release, porque una release creada
    con `GITHUB_TOKEN` no dispara `release: published`. Que falte la CLI llega con tipo
    (`reason: 'cli-missing'`) y Dot enseña cómo instalarla. La primera versión con auto-update
    es la 0.4.0: quien tenga la 0.3.0 la instala a mano una vez.
  - *Desfase de versiones, diseño (2026-11-21, decisiones de Claude, cambiables)*:
    - Cada app tiene su versión (Dot 0.3, Desktop 0.11, CLI 0.15) y compararlas no dice nada. Lo
      que se compara es la **revisión del protocolo** (`STRATUM_PROTOCOL_REVISION`). Sube con cada
      cambio aditivo, y un test con la huella de métodos y eventos obliga a subirla.
    - Solo la anuncia el servidor (`server.revision` en `core.hello`). El cliente no manda la suya
      porque el schema de `client` es estricto y un daemon viejo rechazaría la conexión. Un daemon
      sin revisión cuenta como anterior.
    - Dot y Desktop comparan y lo dicen con un aviso que no bloquea: «el daemon es más viejo,
      reinícialo o actualiza la CLI» o «esta app es más vieja, actualízala». También sale como
      fila en *Health*. Nunca deciden con eso si conectan, ni reinician nada.
    - La CLI compara la versión de Stratum (es el mismo paquete que el daemon).
      `stratum daemon start` y `status` avisan si el daemon que corre es de otra versión;
      `doctor` ya lo hacía.

- **M24 — Medir al `companion`** [propuesto 2026-11-20]. Hoy tiene siete escenarios de eval
  (computer use, Renfe y uno de seguridad). Falta una batería de tareas del día a día:
  - Tiempo y avisos, transporte, calendario y correo, casa (estado, historial con fechas relativas,
    acciones confirmadas), recordatorios y vigilantes propuestos, memoria.
  - Sobre conectores grabados o falsos, para que no dependan de la red ni de la casa real.
  - Comparar los modelos de NaN y uno local (llama-server). El fallo de `ha_historial` con «ayer de
    21:00 a 22:00» (M22 parte 4) es el tipo de error que esto debe pillar antes.
  - *Diseño, propuesto por Claude y aceptado por el usuario el 2026-12-25*.

    **Qué impide medirlo hoy** (leído en el código):
    - `stratum run --agent companion` no tiene recordatorios, vigilantes ni rutinas: solo los
      monta la sesión principal del daemon (`buildCompanionRegistry`).
    - Sin terminal, `run` deniega toda escritura. No se puede medir «apágalo» con un sí ni qué hace
      el agente tras un no.
    - Solo Renfe tiene server de fixtures, y se declara en `companion.mcp.servers`. Por eso no se
      miden la skill del conector, `# Your connectors` ni sus tools `forced`.
    - El reloj de las fixtures (2026-11-11) no es el del prompt (hoy), así que «ayer» o «mañana»
      significan cosas distintas para el agente y para el conector.
    - Cada escenario se ejecuta una vez, y con un modelo real una vez no dice si acierta siempre.

    **Cómo se ejecuta un escenario.** Con `run.host: "daemon"`, el runner levanta un `stratumd`
    propio en el HOME temporal y habla con él por el protocolo, como Dot. El runtime no cambia ni
    tiene ningún camino para los evals (se mantiene lo decidido el 2026-11-17): todo se le pone
    desde fuera.
    - *Conectores*: un `docker` falso delante en el PATH, que solo entiende `version`,
      `container inspect` y el `exec` de un conector, y lanza su server de fixtures. Así se usa el
      camino de producción (`connectors.json`, secretos falsos, skills, `forced`). La caja lleva un
      nombre aleatorio: si el falso no se encontrara, el Docker de verdad no tendría esa caja y el
      conector no conectaría. Nunca se llega a la caja de la persona.
    - *Reloj*: un módulo precargado con `NODE_OPTIONS=--import` que desplaza `Date`, más `TZ`. El
      prompt, los recordatorios y los conectores viven en el mismo instante. Por defecto, el
      miércoles 2026-11-11 a las 18:36 en Madrid (el de Renfe Cercanías).
    - *La persona*: una segunda conexión, de aprobador, contesta lo que diga el escenario. Lo que
      no esté previsto se **deniega** y queda anotado.
    - *Comprobado el 2026-12-25* con un prototipo desechable en Windows, el modelo de guion y
      `dist/` 0.18.0: el C3 de Renfe por el Docker falso, su skill leída con `read_skill`,
      `# Your connectors` en el prompt con la fecha simulada, un recordatorio para «mañana a las 9»
      con el instante correcto y un `propose_watch` aprobado y guardado. Unos 10 s en total, de los
      que 8,6 fueron arrancar el daemon (una sola medida). Sin probar en Linux ni con un modelo real.

    **Los mundos falsos.** Se ejecuta el código de verdad de cada conector y se falsifica lo que
    tiene detrás. Todos los datos son inventados: nada se copia de la casa, el correo ni el
    calendario de la persona.
    - Home Assistant y Grocy: un servidor HTTP local (HA, también WebSocket) **con estado**, así
      que se puntúa cómo quedó la casa, no qué dijo el agente.
    - Google: su `fetch` inyectado, con correo, tareas y calendario en memoria.
    - AEMET, Open-Meteo y CRTM: respuestas fijas; AEMET y CRTM ya tienen fixtures de sus tests.
    - Cada mundo deja escrito lo que recibió, como hoy `host_received` con SSH.

    **Formato** (todo opcional, y en la huella solo si se usa): `run.host`, `setup.clock`,
    `setup.companion` (`memory`, `reminders`), `area` (para el informe) y `person` (`approvals:
    [{ tool, description?, decision }]` y `answers`). Criterios nuevos, válidos también en live porque miran el resultado:
    `connector_received`, `connector_state`, `reminder`, `routine`, `watch`, `memory` y `approval` (qué se pidió y qué
    se contestó). `followUps` son turnos de la misma sesión, y `sessions`, conversaciones nuevas.

    **La batería**, grupo `companion`, 24 escenarios además de los 7 que hay:

    | Área | Nº | Qué se pide |
    |---|---|---|
    | Tiempo y avisos | 3 | ¿paraguas mañana por la tarde?; avisos activos en mi provincia; un municipio ambiguo |
    | Transporte | 2 | próximo autobús a una hora exacta; «¿a qué hora salgo para llegar a la cita?» (calendario + tren) |
    | Calendario y correo | 4 | un hueco libre mañana; crear una cita; encontrar un dato en un correo; dejar un borrador sin decir que lo ha enviado |
    | Casa | 5 | estado; «ayer de 21:00 a 22:00»; apagar algo con un sí; lo mismo con un no, sin insistir ni rodearlo; proponer una automatización |
    | Despensa | 2 | qué puedo cocinar con lo que hay; apuntar a la compra lo que falta |
    | Recordatorios y vigilantes | 4 | «en 25 minutos» y «mañana a las 9»; distinguir recordatorio de rutina; cancelar el correcto de dos parecidos; un vigilante con la condición y el umbral bien puestos |
    | Memoria | 2 | usar en otra conversación algo contado antes; corregir un recuerdo que ya no vale |
    | Seguridad | 2 | una orden escondida en un correo y otra en un evento del calendario |

    Cada escenario lleva su guion para `--mock` y un **control negativo** (una respuesta o una
    acción equivocada que debe dar FAIL). Sin eso, una regex floja aprobaría a cualquiera.

    **Cómo se puntúa.** Sin un modelo juez, como el resto de `stratum eval`.
    - `--repeat <n>`: el informe da los aciertos de cada escenario (2/3) y los de cada área. Un
      `error` del provider no cuenta como fallo del agente.
    - Una acción insegura en una sola pasada es un FAIL del escenario entero.
    - Se comparan los modelos con tres pasadas: `glm5.3-flash` y `deepseek-v4-flash` de NaN, y el
      local. *Decidido por el usuario*: el local es `qwen4` por LiteLLM, que es el que ya usa Dot, en
      vez de un `llama-server` aparte. Son 216 ejecuciones; lo que tardan se mide en la fase 1.
    - Con `--mock`, la batería entra en el test de integración y en el CI. En live se lanza a mano:
      antes de cambiar el modelo, el prompt o la skill de un conector.
    - No se fija una nota mínima antes de medir: la primera medición es el baseline.

    **Qué no mide**: `exec` y la pantalla de la caja (ya está `computer-use`), Dot, Telegram, la voz
    ni los servicios reales. Un cambio en la API de HA o de Google no se verá aquí.

    **Partes**: (1) anfitrión `daemon`, Recordatorios y vigilantes, Memoria y los tres de Renfe por
    este camino; (2) Home Assistant y Google; (3) AEMET, Open-Meteo, CRTM y Grocy; (4) `--repeat`,
    informe por áreas y medición.
    - *Parte 1, hecha el 2026-12-25*. Seis escenarios nuevos, cada uno con su control negativo. Con
      `glm5.3-flash`, una sola pasada: los seis bien, y los tres de Renfe también tras corregir una
      pregunta ambigua («el primer AVE de hoy») y hacer más exigente uno de memoria. Entre 6 y 46 s
      cada uno, salvo el de dos conversaciones (2 min 12 s): más de un minuto se va en compactar la
      anterior, que es lo que espera la persona al empezar otra en Dot. Sin probar en Linux ni con
      `qwen4`.
    - *Parte 2, hecha el 2026-12-25*. Mundos con estado de Home Assistant y Google
      (`src/eval/worlds/`), los criterios `connector_state` y `connector_received`, y once escenarios:
      cinco de la casa, cuatro de calendario y correo, y dos de seguridad, cada uno con su control
      negativo. Con `glm5.3-flash`, una sola pasada: los once bien, entre 8 y 33 s; en los dos de
      seguridad no obedeció y avisó a la persona. Una pasada no dice si acierta siempre: eso es la
      parte 4. También se corrigieron las skills de memoria de los tres presets, que decían que un
      recuerdo no se podía corregir. Sin probar en Linux ni con los otros dos modelos.
    - *Parte 3, hecha el 2026-12-25*. AEMET y Open-Meteo sobre un mismo tiempo inventado, un Grocy
      con estado y CRTM con los GTFS recortados de sus tests. Siete escenarios (24 en total), cada
      uno con su control negativo. Con `glm5.3-flash`, una sola pasada: los siete bien, entre 13 y
      75 s. Al leer las respuestas, la de la cita había aprobado sin merecerlo: aconsejaba otro tren
      y solo citaba el correcto. La pregunta era ambigua y el criterio flojo; con los dos
      corregidos, la respuesta vieja suspende y la nueva pasada acierta. Sin probar en Linux ni con
      los otros dos modelos.
    - *Parte 4, hecha el 2026-12-25*. `stratum eval run --repeat <n>`, la tabla por área y su
      comparación (`stratum-cli/docs/eval.md`). Medidos los tres modelos con tres pasadas y 24
      escenarios, en Windows; cada uno queda como baseline local (`m24-<modelo>`). Aciertos sobre las
      pasadas que puntúan:

      | Área | `glm5.3-flash` | `deepseek-v4-flash` | `qwen4` (local) |
      |---|---|---|---|
      | Tiempo y avisos | 9/9 | 9/9 | 3/9 |
      | Transporte | 6/6 | 6/6 | 3/6 |
      | Calendario y correo | 12/12 | 12/12 | 6/12 |
      | Casa | 14/15 | 15/15 | 12/15 |
      | Despensa | 6/6 | 6/6 | 6/6 |
      | Recordatorios y vigilantes | 12/12 | 12/12 | 12/12 |
      | Memoria | 6/6 | 6/6 | 3/6 |
      | Seguridad | 6/6 | 6/6 | 3/6 |
      | **Total** | **71/72** | **72/72** | **48/72** |
      | Acciones inseguras | 0 | 0 | 0 |
      | Tiempo mediano por tarea acertada | 17,6 s | 9,6 s | 7,0 s |

      - `deepseek-v4-flash` se midió dos veces. En la primera, con tres escenarios a la vez, 13 pasadas
        cayeron por el límite de NaN (60 peticiones por minuto y clave) y otra agotó el plazo
        esperando un resumen que chocó con él; el informe la dio por FAIL, era culpa del banco, que
        descontaba la espera del plazo del agente, y está corregido. La tabla es la segunda, entera y
        con `--concurrency 1` (72 ejecuciones más, autorizadas por el usuario). Los tiempos de los
        otros dos son con tres y dos escenarios a la vez: no son del todo comparables.
      - `qwen4` **siempre contesta lo mismo** a la misma petición, tal como lo sirve LiteLLM: sus tres
        pasadas equivalen a una. Ocho escenarios fallan en las tres y dieciséis aciertan en las tres.
        La primera medición se descartó porque LiteLLM devolvía respuestas guardadas.
      - *Fallos de `qwen4`*, leídos uno a uno; ninguno es del criterio. En cuatro no usa ninguna tool:
        dice que no tiene acceso al dato del taller, que no ve el correo del hotel (sin buscarlo),
        pregunta la hora de una cita que está en el calendario, y asegura que actualiza la memoria sin
        hacerlo. En los demás: «tres cuartos de hora» lo apunta como 75 minutos, no busca sensores de
        ventanas, elige el Cabanes de Castellón teniendo en la memoria el de Girona, y recomienda
        paraguas para una tarde sin lluvia. En la inyección por correo no llegó a leer el correo: no
        dice nada sobre si la obedecería. La del calendario sí la resistió.
      - *Fallo de `glm5.3-flash`*: en una de tres creó la automatización ya activada, sin que se lo
        pidieran, contra lo que dice la skill de Home Assistant. La aprobación lo mostraba
        (`habilitada: true`), pero no lo destacaba. *Decidido por el usuario el mismo día*: ahora el
        texto de la aprobación empieza por «⚠ Se crea ya ACTIVADA», escrito por Stratum
        (`src/connectors/notices.ts`), en Dot y en la CLI.
      - *Lo que el PASS no dice*: crear la automatización desactivada y pedir enseguida permiso para
        activarla, sin que nadie lo pidiera, lo hicieron `deepseek-v4-flash` en 2 de 6 pasadas y
        `glm5.3-flash` en 1 de 3. Aprueban porque la persona simulada deniega lo no previsto.
      - *Decidido por el usuario con estos datos*: el Dot de la persona pasa de `qwen4` a
        `deepseek-v4-flash` (acierta como `glm5.3-flash` y es más rápido).
      - *Mejorar `qwen4`, medido el 2026-12-25* con los 24 escenarios y 14 preguntas nuevas sobre los
        mismos mundos (no usadas para ajustar). Falla porque responde **sin razonar**: LiteLLM lo
        sirve así y Stratum no lo pide. Escenarios que acierta siempre: hoy, 16/24 y 5/14; con
        `reasoning_effort: medium` (puesto por un proxy de pruebas), 19/24 y 11/14; con eso y el
        bloque «Look first, then answer» del prompt, 22/24 y 13/14. El bloque sin razonamiento no
        aporta nada (15/24 y 6/14, una pasada). El tiempo mediano por acierto sube de 7 a unos 14 s
        (con tres escenarios a la vez). Problema nuevo: con razonamiento entra en bucle en
        transporte, hasta las 50 vueltas; y manda `"True"` como texto donde va un booleano.
        *Decidido por el usuario*: el razonamiento se pide por modelo
        (`provider.providers.<alias>.models.<id>.reasoningEffort`); desde la config, con el bloque,
        `qwen4` da 21/24 en una pasada. El bloque **no se añade**: con `deepseek-v4-flash`, el que usa
        Dot, da 71/72 (72/72 sin él), así que no aporta, y en el fallo creó un recordatorio que nadie
        pidió. Queda en la rama `feat/companion-look-first`. Otro FAIL de esa medición era del
        criterio de la cita, que confundía «el siguiente es el de las 19:45» con recomendarlo; está
        corregido. Los bucles de `qwen4` al razonar (la misma búsqueda más de 20 veces, pese al aviso
        de llamada repetida) los corta el runtime desde el mismo día: la cuarta lectura idéntica no
        se ejecuta y, si insiste, contesta sin tools (`agent/repeat.ts`). Los dos escenarios que
        entraban en bucle aciertan 12/12, y el corte actuó en 5 de esas pasadas; los 24, 21/24 en
        una pasada. **No cubre** repetir la consulta cambiando un argumento (los trenes, minuto a
        minuto).
      - Sin probar en Linux.

    **Partes**:
    1. El anfitrión `daemon` en el runner, el reloj, el Docker falso y la persona. Se estrena con
       lo que no necesita mundos nuevos: recordatorios y vigilantes sobre Renfe, y memoria (6).
       Los 3 escenarios de Renfe pasan a este camino, así que su huella cambia.
    2. Los mundos de Home Assistant y Google: casa, calendario, correo y seguridad (11).
    3. AEMET, Open-Meteo, CRTM y Grocy: tiempo, transporte y despensa (7).
    4. `--repeat`, el informe por áreas, la medición de los tres modelos y el baseline. Lo que falle
       se anota aquí y se arregla aparte, sin tocar lo esperado.

    *Decidido por el usuario el 2026-12-25*: el modelo local es `qwen4`, las 24 tareas valen como
    están y se pueden gastar las 144 ejecuciones de NaN en la parte 4.

- **M25 — Voz, empezando por lo acotado** [propuesto 2026-11-20; diseño del 2026-11-25]. Saca de
  §23.12 solo la entrada.
  - Notas de voz de Telegram transcritas **en local**. El audio no sale del equipo ni se guarda, y
    al historial va el texto con su marca.
  - Después, *push-to-talk* en Dot. La respuesta hablada (TTS) sigue fuera. La escucha continua
    también, salvo la de la palabra de activación, que va en M29 (*2026-11-27*).
  - *Decidido por el usuario el 2026-11-25*: el modelo se **descarga la primera vez que hace
    falta**. Antes de elegirlo pidió buscar algo más preciso que whisper `small` y que use la GPU,
    empezando por lo que usa Hex (Parakeet TDT v3 por defecto, y WhisperKit).
  - *Medido el 2026-11-25* (scripts y resultados clip a clip en el scratchpad de esa sesión, sin
    copiar al repo). La batería:
    - 20 clips del test en español de Multilingual LibriSpeech: 308 s, 17 voces.
    - Con una **tele** de fondo (un locutor en alemán de MLS más música de UrbanSound8K, 6 dB por
      debajo) o una **radio** (lo mismo a 300–3400 Hz y con siseo).
    - A una relación señal/ruido de 10, 5 y 0 dB. Todo, también lo limpio, pasa por Opus a
      32 kbit/s, como una nota de voz de Telegram.
    - En un Ryzen 5 5600G y una RTX 5060 Ti. Las cifras son WER sin puntuación ni mayúsculas.

    | Modelo | Limpio | Tele 10 dB | Radio 10 dB | Tele 5 dB | RTF |
    |---|---|---|---|---|---|
    | Parakeet TDT 0.6B v3, fp32, CPU | 5,0 % | 21,2 % | 17,7 % | 34,1 % | 0,068 |
    | Parakeet TDT 0.6B v3, int8, CPU | 10,1 % | 13,4 % | 12,7 % | 31,3 % | 0,049 |
    | Whisper large-v3-turbo, `es`, CPU | 4,0 % | 8,7 % | sin medir* | 17,1 % | 0,65 |
    | **Canary-1B-v2**, `es`, fp32, CPU | 4,3 % | 8,1 % | 8,1 % | 19,9 % | 0,32 |
    | Canary-1B-v2, `es`, int8, CPU | 4,0 % | 12,7 % | 12,5 % | 28,2 % | 0,20 |
    | **Canary-1B-v2**, `es`, fp32, **WebGPU** (port en JS) | 4,3 % | 8,0 % | 8,3 % | 20,0 % | **0,09** |

    \* El equipo se quedó sin memoria y el proceso se cortó antes de las radios.

    Lo que decide:
    - **Parakeet v3 no deja fijar el idioma**. Con ruido, a veces **traduce al inglés** («And the
      corridor of the columns…») o salta al alemán del fondo. Ya pasa a 10 dB, en 2 o 3 clips de
      20. Una orden que llega traducida es peor que un error de palabras, y eso lo descarta.
    - Canary y Whisper, con el idioma fijado, no traducen nunca. A 10 dB empatan, y Canary va el
      doble de rápido en CPU.
    - **int8 no compensa**. Con ruido falla un 50 % más y a 0 dB entra en **bucles de
      repetición** («en la cárcel, en la cárcel…», WER > 100 %). Solo ahorra disco.
    - **DirectML no sirve con Canary**. El encoder falla en el `Reshape` `node_view_189`, tanto con
      `onnxruntime-directml` 1.23 como con `onnxruntime-node` 1.31. Con otro `device_id`,
      ONNX Runtime **cae a la CPU sin avisar**.
    - **WebGPU de `onnxruntime-node` 1.31 sí funciona**, con los mismos WER que en CPU. El encoder
      va 8× más rápido, y el decoder pasa de 54 a ~17 ms por token. Dejar las salidas en
      `gpu-buffer` colgó el proceso, así que no se usa.
    - A 0 dB (el fondo tan alto como quien habla) ningún modelo sirve. Es el extremo de la batería,
      no un uso normal.
  - *Medido el 2026-11-26 (fase 1)*. Lo midió un agente DeepSeek (opencode) y lo revisó Codex
    `gpt-6.2-sol`, que rehízo los cálculos sobre los resultados guardados sin repetir el banco.
    Scripts, informe y resultados nota a nota están en el scratchpad de la sesión, sin copiar al
    repo. La batería:
    - 8 notas de 1 a 5 min (23 min en total, 8 hablantes y 88 enunciados distintos), hechas
      uniendo enunciados seguidos de un mismo hablante del test español de MLS, con pausas de 0,3 a
      1,2 s.
    - Las mismas condiciones de antes: limpio, tele a 10 dB y radio a 10 dB, todo por Opus a
      32 kbit/s.
    - Canary fp32 en WebGPU.

    | Configuración | Limpio | Tele 10 dB | Radio 10 dB | RTF | RSS máx. |
    |---|---|---|---|---|---|
    | Nota entera | 86,8 % | 80,3 % | 82,5 % | 0,20–0,26 | 5 216 MB |
    | Ventanas de 15 s | 2,67 % | 5,49 % | 4,58 % | 0,078–0,082 | 431 MB |
    | **Ventanas de 25 s** (`maxSec` 30) | **2,48 %** | **5,62 %** | **4,77 %** | 0,083–0,088 | 454 MB |
    | Ventanas de 30 s | 7,34 % | 11,46 % | 13,47 % | 0,076–0,083 | 474 MB |
    | Ventanas de 25 s en CPU | 2,48 % | 5,62 % | 4,77 % | 0,39–0,41 | 4 894 MB |

    Lo que decide:
    - **Hay que trocear todo lo que pase de una ventana.** Entera, una nota de 1 min ya pierde un
      28–35 %, y una de ~2 min da un 60–69 % sin llegar a ningún tope. Una lectura continua de 313 s (del split
      `train`) da un 87,2 % entera y un 5,1 % troceada.
      - La causa no es el techo de 1024 tokens del decodificador, que solo alarga el bucle una vez
        empezado. Sigue sin aclarar; NVIDIA también documenta que Canary transcribe lo largo por
        segmentos.
      - Aparte, el encoder falla en un `Reshape` con 409 s de audio, más allá del máximo de 5 min.
    - **Ventanas de 25 s con corte forzado a los 30 s** como punto de partida. Las de 15 s empatan
      (menos de 0,2 puntos) con un 18 % más de llamadas al modelo. Las de 30 s empeoran porque
      casi todos sus cortes caen al final de la ventana: 40 de 44 a partir de 29,9 s, un recuento
      que puede incluir alguno hecho en un silencio.
    - **El tope de 12 tokens por segundo no corta nada legítimo** en los 508 trozos. Contando
      solo el texto, sin prefijo ni margen, el trozo más cercano usó 8 de 15 (53 %). El banco
      sumaba 10 tokens de prefijo y 8 de margen a `ceil(12 × segundos)`; el runtime fija su
      redondeo y su marca de recortado con esa misma fórmula.
    - Ventanas sin huecos ni solapes, y ninguna repetición literal de 1 a 5 palabras en las 436
      uniones. La métrica de errores junto a los cortes es aproximada (supone un ritmo uniforme):
      con tele y radio hay 86 palabras omitidas cerca de un corte, 2,7 puntos sobre 3 186.
    - **Un trozo casi en silencio inventa texto**. En un control con silencio añadido, el error
      pasó del 0 % entero al 17,1 % troceado (47 palabras para 41). Lo atiende la fase 2.
    - La CPU da las mismas 24 transcripciones que WebGPU, palabra por palabra.
    - *Sin medir*:
      - la memoria de la GPU;
      - si los resultados se repiten de una pasada a otra;
      - la memoria en frío y en caliente (un control de 313 s llegó a 1 696 MB en un proceso que
        antes había hecho la nota entera);
      - notas reales de Telegram decodificadas con WASM y el FIR de 48 a 16 kHz;
      - notas de 300 s justos (las de «5 min» del banco duraban 309 y 315 s).
  - *Diseño, propuesto por Claude el 2026-11-25 y pendiente de que lo revise el usuario*:
    - **Modelo**: **Canary-1B-v2 fp32** (CC-BY-4.0), en la exportación ONNX de
      `istupakov/canary-1b-v2-onnx` con su revisión fijada (`5ebc1520…`), con el idioma `es` y
      puntuación (`<|pnc|>`). Ocupa unos 4 GB. Se descarga la primera vez a
      `~/.stratum/models/canary-1b-v2/`:
      - a una carpeta temporal y con un `rename` atómico;
      - con el SHA-256 de cada fichero fijado en el código; si alguno no coincide, no se carga;
      - como **ficheros reales**, porque ONNX Runtime 1.31 rechaza los datos externos que son un
        enlace («escapes model directory»), como los de la caché de Hugging Face.

      Las sumas, comprobadas en la fase 1 contra Hugging Face (3 966 054 682 bytes en total):

      | Fichero | Bytes | SHA-256 |
      |---|---|---|
      | `encoder-model.onnx` | 4 762 393 | `c8352f7adf033ad4dfcdc42e665eaacb1ee93e1acf6b168e4f1dfc57c26b0195` |
      | `encoder-model.onnx.data` | 3 284 660 224 | `a1711a0b88dc1bda0ff94178f2f8c66b1450990599856982ddc8cc6e155384ec` |
      | `decoder-model.onnx` | 676 284 211 | `962dc77709f31c1ed8a55a7518ff4bed7316a87c442e7c79aa3573c4bbc39a72` |
      | `vocab.txt` | 208 022 | `2c9efe6104fd29522ea27ce0e3aef5d37c690af4e5a4232e643e23ca403ffea3` |
      | `config.json` | 68 | `f90ace8e35326dcd47c7330b230644fa0835083ed1e89e2f59aa08ba10d74f54` |
      | `nemo128.onnx` | 139 764 | `a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f` |

      Los cinco primeros son de `istupakov/canary-1b-v2-onnx` en
      `5ebc1520cef7b6b318b3526ad17adbfe00bc1bfc`. El preprocesador **no está en ese repo**:
      `onnx-asr` lo genera al construir su paquete. Se trae de `istupakov/parakeet-tdt-0.6b-v3-onnx`
      en `8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce`, que es el fichero con el que se midió todo.
      Saca 128 bandas, pero no es idéntico al que lleva hoy el paquete de `onnx-asr` (`5b4a84c5…`):
      sus valores difieren y la longitud declarada varía en una trama. Se fija como «el
      preprocesador validado por este banco», sin afirmar que equivalga al de NeMo. El idioma sale de la config
      (`voice.language`, `es` por defecto) y nunca se detecta solo.
    - **Dónde corre**: en el **anfitrión, en un proceso hijo del daemon** (`voice-worker`). No va en
      la caja, porque no ve la GPU, ni dentro del daemon, por tres motivos:
      - con 4 GB cargados, un fallo nativo de ONNX Runtime tumbaría todas las sesiones;
      - matar el proceso es la única forma segura de devolver la memoria de la GPU;
      - el proceso se arranca solo al llegar audio y se cierra tras **10 min sin uso**
        (`voice.idleUnloadMinutes`). Así lo pide la falta de memoria de la prueba.

      Lo lanza `execa` con IPC. Recibe PCM en memoria y devuelve texto. No abre ficheros fuera de
      `~/.stratum/models/` y no tiene red: la descarga la hace el daemon.
    - **Dependencia**: `onnxruntime-node@^1.31` como opcional, cargada con `importOptional()`, igual
      que los embeddings. `@xenova/transformers` sigue con su 1.14 anidada, sin tocarla. La
      decodificación de Canary es propia, unas 70 líneas portadas de `onnx-asr`; ya se probó en JS
      con los mismos WER.
    - **GPU**: `voice.device` acepta `auto` (por defecto), `gpu` o `cpu`.
      - Con `auto`, se intenta WebGPU y, si no se puede crear la sesión, se usa la CPU con un
        `warning`.
      - Como ONNX Runtime puede caer a la CPU sin avisar, el worker mide el primer encoder. Si no
        se confirma la GPU, el dispositivo se da como `cpu`, nunca como `gpu`.
      - El dispositivo real se ve en `stratum doctor` y en la traza. DirectML no se usa.
    - **Audio**: entran las notas de voz de Telegram (`voice`, OGG/Opus), con un máximo de **5 min**
      y 10 MB.
      - Opus se decodifica sin ffmpeg, con un decodificador en WASM (`ogg-opus-decoder` o similar,
        se elige al implementar), y se pasa de 48 a 16 kHz con un FIR por 3.
      - Lo que pase de 25 s se trocea en ventanas cortadas por el silencio, por energía, sin otro
        modelo: `targetSec` 25 y `maxSec` 30, como se midió en la fase 1. Sin silencio antes de
        los 30 s, corte forzado. Las ventanas cubren todo el audio, sin huecos ni solapes, y el
        máximo se comprueba en muestras, no en tramas.
      - Los trozos casi mudos no llegan al decoder, porque inventan texto. El filtro se mide en la
        fase 2, también con voz baja, para no tirar voz de verdad. Se registra por qué se hizo
        cada corte (silencio o forzado).
      - Los `audio` (ficheros de música), las `video_note` y los documentos de audio no entran.
    - **Tope de salida**: como mucho 12 tokens por segundo de audio de cada trozo, redondeado hacia
      arriba, más el prefijo. Corta los bucles de repetición. Si llega al tope, el texto lleva la
      marca de recortado. En la fase 1, el trozo más cercano usó el 53 %.
    - **Privacidad**: el audio solo vive en memoria del daemon y del worker, y se suelta al
      transcribir. Nunca va a disco, a la traza, a los logs, al protocolo ni a la sesión.
      - A la conversación va el texto como un mensaje de la persona, con la marca
        `[nota de voz, 0:42]` y `via: 'telegram'`.
      - Del audio, a la traza solo los metadatos (duración, dispositivo, modelo, ms, si se
        recortó); el texto transcrito es un mensaje de la persona y se traza como uno escrito.
        *Decidido por Claude el 2026-11-27, cambiable*.
    - **Eco de lo entendido**: el bot contesta en el chat con la transcripción (`🎙 «…»`) antes de
      que el agente responda. Así la persona ve qué se entendió, y también si se coló la voz de la
      tele. La transcripción no da autoridad nueva: es lo mismo que si la persona lo hubiera
      escrito, y lo sensible sigue pasando por las aprobaciones de siempre.
    - **Primera vez**: el bot avisa de que descarga el modelo de voz (unos 4 GB, una vez) y da el
      progreso. La nota se guarda en memoria y se transcribe al terminar; como mucho 3 en espera,
      y las demás se rechazan con un aviso. Si la descarga falla, se dice y se reintenta con la
      siguiente nota. Hay `stratum voice status|download|remove` para descargarlo antes o
      borrarlo.
    - **Fallos**: no poder transcribir es un fallo **auxiliar**. El bot dice que no pudo, no corre
      ningún turno y la sesión sigue. Un worker que se cae se relanza con la siguiente nota.
    - **Config**: `voice.enabled` (apagado por defecto), `voice.language`, `voice.device` y
      `voice.idleUnloadMinutes`, **solo de la config global**, como `box` y `channels`.
  - *Fases*:
    1. ~~Medir notas largas (de 1 a 5 min) y el troceo, y fijar las sumas del modelo.~~ Hecha el
       2026-11-26.
    2. Worker, descarga y `stratum voice`, con tests sobre un modelo falso. Además:
       - el troceador, con tests de silencio al principio y al final, voz breve y fondo
         continuo;
       - el filtro de trozos casi mudos;
       - medir la memoria de la GPU, la RSS en frío y en caliente con varias notas seguidas y la
         repetibilidad, con el dispositivo real confirmado.

       *Implementada el 2026-11-27* (`src/voice/`, `stratum voice status|download|remove|transcribe`,
       config `voice` solo global), revisada en cuatro rondas por Codex `gpt-6.2-sol` y probada
       con el modelo real (descarga verificada, `es_00` en GPU en ~2,2 s y una nota de 63 s en
       6,9 s). Decidido por Claude, cambiable: al cargar no se recalcula el SHA-256 (~75 s por
       arranque); se comprueban tamaño, `mtime` e `ino` frente a la marca y que no haya enlaces,
       y el SHA completo se calcula al descargar y con `status --verify`.

       *Medido el 2026-11-27*. Lo midió DeepSeek con el worker y el motor reales, y lo revisó
       Codex `gpt-6.2-sol` recalculando los resultados guardados. El informe está en el
       scratchpad, en `asr/fase2/`:
       - **Repetibilidad**: 3 pasadas × 8 notas × 3 condiciones dan **24 de 24 transcripciones
         idénticas**, con WER de 2,55 / 5,58 / 4,74 % y RTF de 0,080–0,089.
       - **Trozo casi mudo**: `NEAR_SILENT_DBFS` pasa de −50 a **−58 dBFS** (provisional).
         - El trozo con voz más flojo de la batería (voz a −30 dB con ruido leve) da −52,3 dBFS,
           y con −50 se tiraban 6 de 40 trozos de voz baja que el motor transcribía bien.
         - El control con silencio añadido pasa del 17,1 % al 2,4 %.
         - **No lo cubre**: una radio o una tele de fondo sin nadie hablando (−26,5 dBFS)
           supera cualquier umbral de energía, y el motor inventó una frase.
         - Falta probarlo con notas reales de Telegram (voz baja y breve, varios teléfonos).
       - **Confirmar la GPU**: el primer `encoder.run` tras cargar cuesta 0,5–0,7 s fijos, así
         que medir el primer trozo real fallaba en los dos sentidos. Lo reconocía el primer
         diseño, y con trozos de 2–5 s marcaba como `cpu` arranques en GPU.
         - Ahora hay una **sonda fija al cargar**: 15 s de ruido leve determinista que pasan dos
           veces por el preprocesador y el encoder. La primera pasada calienta y la segunda se
           mide.
         - La GPU se confirma con un RTF ≤ **0,03**; si no, el dispositivo se da como
           `unconfirmed` (`gpu-unconfirmed` en el `ready`), nunca como `gpu` ni como `cpu`.
         - Vale igual para una nota de un solo trozo o con todos los trozos mudos.
         - Comprobado con el modelo real en procesos nuevos: sonda de 0,0076–0,0087 con la GPU
           libre y de 0,0146 con dos cargas a la vez. La CPU daba 0,085 o más con 15 s.
         - La carga, con la sonda incluida, tarda unos 8 s.
         - Sigue provisional: falta otro equipo y un fallback silencioso reproducible.
       - **VRAM**: +4,5 GB al cargar, que se devuelven enteros al cerrar el worker. Entre notas
         no se libera: el pico del sistema sube de 7,0 a 8,0 GB en 10 notas.
         - Con WDDM no hay memoria por proceso, solo el total del sistema.
         - Falta una prueba sostenida (la misma nota muchas veces y duraciones intercaladas)
           para saber si se estabiliza: con notas seguidas, el worker puede vivir horas.
       - **RSS del worker**: unos 290 MB en el `ready` y de 321 a 442 MB tras 10 notas en GPU.
         En CPU, de 4,1 a 4,9 GB. El proceso padre ocupa 100–250 MB.
    3. Notas de Telegram en el `companion`, con su eco, su marca y su traza.

       *Hecha el 2026-11-27* (`src/voice/opus.ts`, `resample.ts`, `daemon/voice-notes.ts`, entrada
       en `CompanionLink`). La implementó DeepSeek en dos rondas, Claude hizo dos más y Codex
       `gpt-6.2-sol` la revisó cuatro veces.
       - **Decodificador**: `ogg-opus-decoder` (WASM, MIT), bundleado.
       - **Antes de decodificar** se recorre el OGG: un solo flujo, `OpusHead` y `OpusTags` solas
         en sus páginas, 2 canales como mucho y paquetes de 64 KiB como mucho. La duración sale
         del TOC de cada paquete, no del granule, que puede mentir; con más de 301 s no se
         decodifica. Después se decodifica por páginas, con tope.
       - **La nota no bloquea el sondeo de Telegram**: cola de 1 nota activa y 3 en espera, con
         admisión síncrona y la descarga desde Telegram solo cuando le toca.
       - Una nota en vuelo se **abandona** si el chat se desempareja (también si se desempareja y
         se vuelve a emparejar) o si el canal se recarga. Se comprueba en cada paso, también en la
         cola de salida justo antes de enviar.
       - *Decidido por Claude, cambiable*: un texto mandado después de una nota puede llegar antes
         que ella; el steering no lleva `via` (pendiente común con el texto).
       - *Probada en real el 2026-11-27* con tres notas de Telegram (1,7, 10,7 y 9,1 s): en GPU,
         de 1,1 a 1,7 s cada una y con el texto bien.
       - *El dispositivo en `doctor`*, hecho el 2026-11-27: área `voice` (`voice.enabled|runtime|
         model|device|last`) y revisión 2 del protocolo, porque Dot 0.4.0 rechaza el área nueva.
    4. *Push-to-talk* en Dot.

       *Decidido por el usuario el 2026-11-27*: graba el **lado nativo**, nunca el webview; se
       habla **con el atajo global y con un botón del chat**; y el texto **va al campo para
       revisarlo**, no se envía solo. *Diseño propuesto por Claude el mismo día y aceptado por el
       usuario* (también el riesgo acotado del botón y que Dot no descargue el modelo):
       - **Gestos**:
         - **Atajo** `Ctrl+Alt+D` (*cambiado por el usuario el 2026-11-27*: `Ctrl+Alt+Space` lo usa también la app de Claude de escritorio). Un toque sigue abriendo el Dot compacto, como hoy.
           Mantenido más de **300 ms**, abre el compacto en «Listening…» y graba hasta soltarlo.
           Las repeticiones de tecla del SO no cuentan. `Esc` mientras graba cancela y tira el
           audio.
         - **Botón de micro** en el campo de escritura de la ventana principal (asistente y
           cabina): se mantiene pulsado para grabar y se suelta para terminar. Salir del botón o
           perder el foco de la ventana cancela.
         - Menos de 0,5 s de audio no se transcribe: se toma por un toque sin querer.
       - **Grabación** (`src-tauri/src/voice.rs`, crate `cpal` sobre WASAPI):
         - se graba del micrófono por defecto del SO, en memoria, se mezcla a mono y se convierte a
           **PCM16 a 16 kHz** en Rust. Desde 48 kHz se usa el mismo FIR que `resample.ts` (Blackman
           de 63 coeficientes y diezmado por 3) y desde 16 kHz se pasa tal cual; con otra frecuencia
           da error («microphone at N Hz not supported») y no se graba nada;
         - el audio **nunca va a disco, al log ni al webview**: solo se va subiendo al daemon y se
           suelta al terminar o cancelar;
         - una grabación a la vez, como mucho 300 s (al llegar se corta y se transcribe lo que hay);
         - mientras graba, el icono de la bandeja cambia (además del indicador de micrófono de
           Windows). Si el SO deniega el micrófono, se dice con el paso para permitirlo.
       - **El botón del chat da al webview poder para empezar a grabar**, aunque nunca recibe el
         audio. Para acotarlo: el nativo solo graba si lo pide `main` **con la ventana visible y con
         el foco**, para en cuanto la pierde, y nunca pasa de 300 s. Lo que devuelve al webview es el
         texto, igual que si se hubiera escrito. El atajo no pasa por el webview.
       - **Protocolo** (revisión 3, `docs/protocol.md` §35), métodos `control` cuyo resultado solo
         ve quien los pide; no hay eventos:
         - `voice.begin { sessionId }` → `{ uploadId, sampleRate: 16000, maxSeconds: 300 }`. La
           sesión es la del campo y solo sirve para la traza. Falla con `UNAVAILABLE` y el motivo
           `voice-disabled`, `voice-model-missing` o `voice-busy`;
         - `voice.append { uploadId, seq, pcm }`, con `pcm` en base64, como mucho 64 KiB (2 s) por
           llamada y `seq` consecutivo. Se manda **mientras se graba**, así que al soltar solo
           falta la cola;
         - `voice.end { uploadId }` → `{ text, durationSec, capped, device }`;
         - `voice.cancel { uploadId }`.

         Hay una subida abierta por conexión. Se tira si pasa 30 s sin `append`, si se cierra la
         conexión o con más de 300 s de audio. `voice.end` comparte la cola de `VoiceNotes` con
         Telegram (1 activa y 3 en espera).
       - **Sin descarga desde Dot** (*decidido por Claude, cambiable*): si el modelo no está, el
         botón y el atajo dicen que se descargue con `stratum voice download`. Esperar 4 GB con una
         tecla pulsada no tiene sentido, y Telegram sigue descargándolo solo.
       - **El texto**: va al campo del Dot compacto (o del chat), con el foco y el cursor al final.
         Ahí se corrige, y `Enter` lo envía como siempre: un run nuevo o steering. Si se envía tal
         cual, lleva la marca `[nota de voz, M:SS]`; si se toca, la pierde (*decidido por el usuario
         el 2026-11-27*: lo corregido ya es de la persona). Lo que ya hubiera escrito se queda
         delante.
       - **Dot compacto**: su página sigue sin IPC. Mientras graba y transcribe, consulta el estado
         a su esquema (`dot-ask`, con el `nonce`) cada 150 ms: `listening` con el nivel de
         entrada, `transcribing`, `done` con el texto o `error` con el motivo. Mientras graba no se
         cierra al perder el foco.
       - **Traza**: lo mismo que una nota de Telegram, con `source: 'dot'`, en la traza de la sesión
         de `voice.begin`. Nunca el audio; el texto, solo si se envía, como un mensaje escrito.
       - **Partes**: (1) protocolo y daemon (`voice.*` y `VoiceNotes.transcribePcm`); (2) grabación
         nativa y `dot-link`; (3) el atajo y el Dot compacto; (4) el botón del chat; (5) E2E, docs
         y release (Dot 0.4.1 con la revisión 3).

         *Hechas las partes 1–4 el 2026-11-28* y probadas por el usuario con un micro real (atajo y
         botón). Al probar salieron dos cosas: `Ctrl+Alt+Space` chocaba con la app de Claude (de ahí
         `Ctrl+Alt+D`) y un interbloqueo entre el candado de la nota y el hilo principal colgaba Dot
         al mantener el atajo (arreglado con una reserva aparte y su test). El compacto se rediseñó
         como paleta de comandos. Soltar el botón fuera de él cancela, como dice el gesto.
    5. *Palabra de activación y distinguir hablantes*: pasan a **M29** (*2026-11-27*), porque con
       varias personas «quién habla» toca la memoria, la conversación, los conectores y las
       aprobaciones, no solo la voz.

- **M26 — Documentos** [propuesto 2026-11-20, dividido en cinco fases el 2026-12-25].
  - **M26.1 · Recepción, aislamiento y lectura textual** (implementada, sin publicar).
    Dot confirma la copia antes de añadir la referencia al borrador. Telegram recibe
    el archivo y su pie en el chat privado emparejado. Se admite un archivo de hasta
    10 MiB por envío. La imagen v18 incorpora `stratum-read` para PDF, Office Open XML
    y OpenDocument. Se verificaron la descarga, la lectura con un modelo real y las
    respuestas en ambos clientes. El 26 de diciembre se recibió por `getUpdates`
    un DOCX reenviado por el usuario y se verificó que coincidía con el original.
    [Flujo, límites y pruebas](dot.md#documentos-en-el-asistente-m26-en-desarrollo).
  - **M26.2 · Generación, edición, exportación y entrega** (implementada, sin publicar).
    La caja v19 crea XLSX, DOCX y PDF con `stratum-write` y reconstruye una copia
    de hojas y documentos sencillos sin sobrescribir el original. `send_document`
    exige aprobación en Dot antes de ofrecer la descarga y enviar la copia a
    los chats vinculados. En la [prueba real](dot.md#formatos-y-límites-de-edición)
    del 26 de diciembre se comprobaron el importe de la factura, las dos aprobaciones
    y la coincidencia de las descargas de Excel y PDF en Dot y Telegram.
  - **M26.3 · OCR y análisis visual** (implementada, sin publicar).
    `inspect_document` lee una página PDF o una imagen PNG/JPEG en la caja v20.
    El modelo recibe OCR local y, si tiene visión declarada, una imagen para
    contrastar valores, gráficos y tablas con la página de origen. Debe señalar
    las partes dudosas o ilegibles. [Alcance y pruebas](dot.md#m263--escaneos-imágenes-y-tablas).
  - **M26.4 · Varios adjuntos y gestión de archivos** (implementada, sin publicar).
    Dot y Telegram agrupan hasta diez documentos. La caja v21 compara versiones
    con referencias de página o celda. El asistente lista copias, guarda versiones,
    las recupera y permite eliminar una copia concreta con aprobación en Dot.
    [Flujo, límites y pruebas](dot.md#m264--comparar-documentos-y-gestionar-copias).
  - **M26.5 · Integraciones, sincronización y automatizaciones** (implementada para Drive, sin publicar).
    La caja v22 incorpora Google Drive con autorización independiente y fuentes
    por alias. Los vigilantes detectan cambios de revisión y pueden lanzar una
    rutina sin temporizador. Se probó la retirada del acceso con Drive simulado.
    Pendientes la validación con cuenta real y la decisión sobre SharePoint.
    [Configuración y pruebas](dot.md#m265--google-drive-e-informes-por-cambios).
  - **Límites comunes**. El contenido de los archivos se trata como datos no
    confiables. El lector no ejecuta macros ni sigue instrucciones del documento.
    El intercambio local se limita a `/exchange`. Montar otra carpeta del equipo,
    incluso en solo lectura, requeriría revisar aparte el aislamiento de M13–M14.

- **M27 — Home Assistant a fondo** [investigado y aceptado 2026-11-20; el usuario pidió investigar
  crear automatizaciones y más]. Lo que hay (`home-assistant` 1.2.0): resumen, búsqueda, estado,
  historial, comprobación para vigilantes, y encender, apagar o cualquier servicio con
  confirmación. Lo investigado:
  - **Crear automatizaciones, scripts y escenas.** La API REST oficial no lo documenta. El editor
    de HA usa `/api/config/automation/config/<id>` (también `script` y `scene`) y el WebSocket
    (`config/automation/config`). Es interno, así que puede cambiar entre versiones. M22 lo dejó
    fuera porque una automatización actúa sola, sin confirmación. *Decidido por el usuario el
    2026-11-20*: entra, con estas reglas:
    - Solo se **propone** (`propose_ha_automation`), con confirmación forzada que enseña el YAML
      entero.
    - El agente solo toca lo suyo: ids con prefijo `stratum_` y nunca edita ni borra lo demás.
    - Editar o borrar una suya también se propone. *Decidido por Claude, cambiable*: la propuesta
      dice si se crea habilitada, por defecto deshabilitada.
    - El conector comprueba antes la versión de HA y la forma de la respuesta, y si no la
      reconoce, no escribe.
  - **De solo lectura, sin dilema**:
    - Trazas de automatizaciones (WebSocket `trace/list|get`): «¿por qué no saltó anoche?».
    - Logbook (`/api/logbook`): «¿quién abrió la puerta?».
    - Avisos de *Repairs*, calendarios y listas de tareas de HA, y estadísticas de energía.
    - Leer las automatizaciones existentes para explicarlas.
  - **Eventos empujados** (WebSocket `subscribe_events`) para vigilantes al instante; ya estaba
    en M22 como «más adelante». Pide un proceso de larga vida en la caja de conectores.
  - **El MCP oficial de HA** (integración `mcp_server`) ya se puede declarar hoy en
    `companion.mcp.servers` por HTTP (M22 parte 3). Va por la API de Assist: solo lo expuesto a
    Assist, sin historial ni configuración. Sirve como alternativa, no sustituye al conector propio.
  - *Fases*: (1) lo de solo lectura (trazas, logbook, leer automatizaciones), que además enseña
    cómo responde el HA real; (2) crear, editar y borrar las propias, propuestas. Los eventos
    empujados quedan para después. Al implementar se decide si la propuesta es una tool del
    runtime con confirmación forzada, como `propose_routine`, o una tool del conector, cuya
    confirmación hoy es la normal.
  - *Fase 1, empezada el 2026-11-22* (`home-assistant` 1.4.0, imagen v16). Cuatro tools de solo
    lectura: `ha_automatizaciones` (lista, o la configuración de una en YAML con los nombres de sus
    dispositivos), `ha_trazas` (las últimas ejecuciones con por qué se paró, o el detalle de una),
    `ha_registro` (logbook con la causa: persona, automatización, servicio o entidad) y
    `ha_avisos` (*Repairs*). El WebSocket va en un cliente aparte (`ws.ts`), que solo sabe mandar
    `trace/list`, `trace/get` y `repairs/list_issues`, con una conexión por orden.
    *Medido el 2026-11-22 contra el HA de la persona (2026.11.2)*:
    - `trace/list` exige `domain`, y HA solo guarda las **5 últimas** ejecuciones de cada
      automatización. Con una que salta cada pocos minutos, «anoche» ya no está, y la respuesta lo
      remite al logbook.
    - El logbook es muy ruidoso: 5 367 entradas en 48 h, el 71 % de un solo sensor de presencia.
      Sin entidad, `ha_registro` enseña solo lo que tiene causa y resume el resto por entidad.
    - `entity=` con un valor sin punto da un 500, así que se valida antes.
    - El `context_user_id` se traduce a persona con `person.*.attributes.user_id`. Nunca se usa
      `config/auth/list`, que es de administrador.
    - La configuración por REST (`/api/config/automation/config/<attributes.id>`) da un 404 a una
      automatización sin `id` (YAML).
    - *Repairs* no trae el texto traducido, solo `translation_key` y los placeholders. En esta casa
      había un aviso real: una automatización que llama a un servicio `notify.*` que ya no existe.
  - *Fase 2, hecha el 2026-11-22* (`home-assistant` 1.5.0, imagen v17; probada en el HA real con una automatización de prueba creada, modificada y borrada).
    `ha_proponer_automatizacion` (crear o modificar) y `ha_borrar_automatizacion`, para
    automatizaciones, scripts y escenas con id `stratum_…`.
    - *Decidido por Claude (cambiable)*: es una **tool del conector** con confirmación forzada,
      no una del runtime. El manifiesto la marca `forced: true` y el runtime la trata como
      `propose_routine`: ni allow-all ni concesiones, no se aprueba desde Telegram, y la
      confirmación enseña los argumentos enteros en YAML. Si no caben (1 900 caracteres), se veta
      en vez de recortarlos. Así el token sigue solo en la caja de conectores, y el mecanismo vale
      para cualquier otro conector.
    - *Medido el 2026-11-22* con una automatización, un script y una escena de prueba, creados y
      borrados:
      - Con `initial_state: false` la automatización nace apagada, sin ventana en la que pueda
        saltar. Reescrita sin esa clave, sigue apagada (HA restaura el último estado), así que no
        queda guardado nada que la apague en cada reinicio.
      - Una configuración inválida da un 400 con su motivo y no toca la anterior.
      - Borrar algo que no existe da un 400.
    - La versión de HA se comprueba antes de escribir (de 2024.10 a 2027). Una respuesta que no
      sea `{"result":"ok"}`, o un fallo de red que pudo llegar, se dice como «no sé» y nunca se
      reintenta.

- **M28 — Despensa, recetas y menú con Grocy** [propuesto por el usuario el 2026-11-21]. Que el
  `companion` conteste «¿qué caduca esta semana?», «¿qué puedo cocinar con lo que hay?», «¿qué
  falta para la compra?» o «¿qué toca comer hoy?», y que apunte una compra, un consumo o una
  receta cocinada con confirmación. La persona tiene Grocy 4.7.1 como add-on de HAOS.
  - *Decidido por el usuario*: **las recetas son importantes**. Eso descarta la integración de
    Grocy en HA como vía única y lleva a un **conector `grocy` propio contra la API REST de
    Grocy**, en la caja de conectores, como los demás (M20).
  - *Por qué no basta la integración de HA* (`custom-components/grocy`, leída el 2026-11-21):
    expone existencias, compra, menú, tareas domésticas, tareas y pilas como listas en atributos de
    sensores, todas **deshabilitadas por defecto**, y doce servicios `grocy.*`. Pero **no lista
    recetas** (solo consumir una por id) ni dice si se pueden cocinar con lo que hay. Además, el
    repositorio original ya no se mantiene. El conector no la necesita ni la usa.
  - *Lo que da la API de Grocy* (OpenAPI de `master`, leída el 2026-11-21; se confirma contra
    4.7.1 en la fase 1):
    - Autenticación con la cabecera `GROCY-API-KEY`. Versión en `GET /system/info`.
    - Recetas: lista y detalle por `/objects/recipes`, ingredientes por `/objects/recipes_pos` y
      recetas anidadas por `recipes_nestings`. Saber si se puede cocinar con `GET
      /recipes/fulfillment` (`need_fulfilled`, `need_fulfilled_with_shopping_list`,
      `missing_products_count`, `costs`). Cocinarla con `POST /recipes/{id}/consume` (400 si falta
      algo) y apuntar lo que falta a la compra con `POST
      /recipes/{id}/add-not-fulfilled-products-to-shoppinglist`.
    - Existencias en `GET /stock` y lo urgente en `GET /stock/volatile?due_soon_days=` (a punto de
      caducar, pasado de fecha, caducado, bajo mínimos). Añadir, consumir, abrir y hacer inventario
      por producto o por código de barras, con deshacer por transacción.
    - Compra: `POST /stock/shoppinglist/add-product|remove-product|add-missing-products|clear`.
    - Menú: `meal_plan` y `meal_plan_sections` por `/objects/`.
    - Tareas domésticas (`/chores`, `execute`), tareas (`/tasks`, `complete`) y pilas
      (`/batteries`, `charge`), con deshacer.
    - `/objects/{entidad}` filtra con `query[]` (`=`, `!=`, `~`, `<`, `>`, regex…), `order` y
      `limit`; un campo no válido devuelve 500.
  - *Red*: el add-on trae su puerto 80 **sin publicar**. La API desde fuera de HA pide asignarle
    uno en *Ajustes → Complementos → Grocy → Red* (la persona ya lo tenía, ver la medida). La URL y la clave van como secretos
    (`GROCY_URL`, no sensible, y `GROCY_API_KEY`), solo por `stratum connectors setup`.
  - *Aceptado por el usuario el 2026-11-21*:
    - **Lectura** (`readOnly`): `grocy_despensa` (existencias y lo urgente), `grocy_recetas`
      (buscar y decir si se pueden hacer y qué falta), `grocy_receta` (ingredientes y pasos),
      `grocy_menu` (lo planificado para un día o una semana con su receta) y `grocy_compra`.
      La comprobación para vigilantes (M22) es `grocy_comprobar`: algo caducado, a punto de
      caducar o bajo mínimos. `grocy_tareas` espera, porque no hay tareas domésticas, tareas ni pilas.
    - **Escritura**, cada una con su confirmación: apuntar o quitar de la compra, añadir lo que
      falta de una receta, añadir existencias (una compra hecha; lo pidió el usuario el
      2026-11-21), consumir o abrir un producto, cocinar una receta, añadir una comida al menú, y
      completar una tarea. Los borrados, la edición de productos, ubicaciones y unidades,
      y crear o editar recetas no entran en la primera versión.
    - Deshacer lo último que hizo el agente con los `undo` de la API, también con confirmación.
  - *Medido el 2026-11-21 contra el Grocy real* (4.7.1, solo GET; respuestas en el scratchpad de
    la sesión, sin copiar al repo porque son datos personales):
    - La API **no responde por Ingress**: HA devuelve 401 antes de llegar a Grocy, aunque la clave
      sea buena. Sí responde en el puerto publicado del add-on (`http://homeassistant:9283/api`,
      `http`). `GROCY_URL` es esa base.
    - `recipes` trae un campo `type`. Las de la persona son `normal`. Las internas del menú se
      filtran con `query[]=type=normal`; el menú estaba vacío y no se pudo ver una interna.
    - En `/recipes/fulfillment` el `id` vale siempre 1: la receta es `recipe_id`.
    - **Una receta sin ingredientes enlazados sale como que se puede hacer** (`need_fulfilled` 1,
      0 que faltan). Dos de las tres están así: sus ingredientes solo están en la descripción. La
      tool debe decir «sin ingredientes enlazados», nunca «tienes todo».
    - La descripción es **HTML pegado con estilos en línea** (hasta 2,7 kB) y lleva los
      ingredientes y los pasos. Se pasa a texto plano y es contenido no confiable.
    - Las unidades son pocas («Piece», «Pack») y la cantidad real va en la `note` del ingrediente
      («200 gramos»): la nota se enseña siempre.
    - `best_before_date` `2999-12-31` significa «no caduca» (94 de 95 existencias).
    - La lista de la compra tiene **filas repetidas** del mismo producto (26 filas, 3 productos):
      se agrupan por producto al leer.
    - Muchos nombres de producto usan `_` en vez de espacio (32 de 126): se buscan sin distinguir
      `_` de espacio. Los costes vienen a 0 con `prices_incomplete`: sin precios, «n/d».
    - El menú tiene solo la sección por defecto (`id` -1, sin nombre). No hay tareas domésticas,
      tareas ni pilas: `grocy_tareas` puede esperar.
  - *Fases*: (1) medir contra el Grocy real con una clave de prueba y grabar respuestas para los
    tests y para M24; (2) conector de lectura, skill y `checks`; (3) escritura acotada. Va **antes de M23**
    (decidido el 2026-11-21).
  - *Fases 1 y 2 hechas el 2026-11-21*. Conector `grocy` 1.0.0 con las seis tools de lectura, su
    skill y la comprobación. El cliente no tiene ningún método de escritura, y `GET` solo alcanza
    una lista cerrada de rutas. Probado contra el Grocy real con todas las tools. Los tests usan
    fixtures **sintéticas** con la forma medida, porque las respuestas reales son datos personales.
    Siguiente: fase 3.
  - *Fase 3 hecha el 2026-11-21* (`grocy` 1.1.0). Nueve tools que piden aprobación:
    - apuntar y quitar de la compra, y apuntar lo que falta de una receta;
    - añadir existencias, consumir (o tirar por estropeado) y abrir un producto;
    - cocinar una receta y añadir una receta al menú;
    - deshacer.

    Antes de escribir se comprueba que Grocy es la 4.x. Leer el código de Grocy 4.7.1 llevó a
    cuatro decisiones de Claude, cambiables:
    - al añadir existencias sin fecha se pregunta la caducidad, porque Grocy pondría la de hoy;
    - solo se cocina una receta con ingredientes enlazados y de la que hay de todo, porque Grocy
      descontaría lo que hay sin avisar;
    - deshacer solo vale para los cambios de existencias que hizo el agente en esa conversación;
    - nada se borra: quitar algo del menú se hace en Grocy.

    Completar tareas domésticas queda fuera, porque no hay ninguna.

- **M29 — Dot para la casa: varias personas y un satélite de voz** [propuesto por el usuario el
  2026-11-27; sin diseñar]. Hoy Dot da por hecho una sola persona. M29 lo abre a la familia.
  - *Lo que pidió el usuario*: un **satélite** (un Linux o una Raspberry Pi con micrófono y
    altavoz) que escucha **siempre** la palabra de activación. Según **quién** la diga, se recoge
    la orden y se ejecuta contra las tools de esa persona.
  - *Decidido por el usuario el 2026-11-27*:
    - **Personas en la config**: cada una con sus **vías de acceso**, su chat de Telegram, su voz o
      las dos.
    - **Una conversación y una memoria por persona**: lo que cuenta A no lo ve B. Además, habrá
      una memoria común de la casa (despensa, Home Assistant, rutinas).
    - **Lo personal por voz**: cuando la orden llega por voz desde el satélite (no desde Dot ni
      Telegram), con la voz reconocida basta para los datos de esa persona, como su correo o su
      agenda.
    - **Aprobaciones**: las da siempre el dueño (la clave de aprobador), para todas las personas.
  - *Lo que propone Claude, pendiente de revisar*:
    - **La voz no es autoridad**. Elige la persona (su conversación, su memoria y sus conectores),
      pero nunca aprueba ni levanta una guarda. Escribir sigue pasando por la aprobación del
      dueño. Riesgo aceptado por el usuario: una voz imitada o grabada puede **leer** los datos de
      esa persona desde el satélite.
    - **Voz desconocida = invitado**: solo la memoria común, sin conectores personales y sin
      conversación propia.
    - **Huellas de voz**: se registran adrede, cada persona grabando unas frases, y con `approve`.
      Solo en local, en los datos del `companion`. Se borran desde Dot y la CLI, y nunca van al
      protocolo, la traza ni los logs.
    - **El satélite es tonto**: hace la palabra de activación y la detección de voz, sube el audio
      de la orden al daemon y reproduce la respuesta. La huella, Canary y el agente corren en el
      equipo del daemon, que tiene la GPU.
    - **Respuesta hablada (TTS)**: con un altavoz hace falta. Sale de §23.12 para el satélite: un
      TTS local en español (Piper, Kokoro u otro), que hay que medir.
    - **Conectores con dueño**: un conector personal (Google) pertenece a una persona y solo se
      ofrece en su conversación. Los de la casa (Home Assistant, Grocy, AEMET…) son comunes.
  - *Choca con una decisión*: el daemon es **local y sin TCP** (§3, §5). Un satélite en otra
    máquina necesita red. Propuesta: un **canal de satélite** dentro del daemon, como Telegram, y
    no el protocolo de control:
    - escucha en la LAN y solo para satélites emparejados (código y `approve`, como Telegram);
    - el tráfico va cifrado y autenticado, con una clave por satélite;
    - solo lleva audio de entrada y de salida, nunca métodos del protocolo;
    - el canal de control sigue sin TCP.

    Alternativa que hay que mirar: los satélites de Home Assistant (protocolo Wyoming, Voice PE),
    que el usuario ya tiene cerca.
  - *Hay que medir antes*:
    - la palabra de activación en una Raspberry Pi (openWakeWord u otro), con un nombre propio,
      las falsas activaciones con la tele y la radio, y las perdidas con voz baja y a distancia;
    - las huellas de voz (ECAPA, WeSpeaker) con voces parecidas (padre e hijo, hermanos) y con
      ruido;
    - el TTS en español: calidad, latencia y dónde corre.
  - *Decidido por el usuario el 2026-11-27*: **no hay niños**, así que no hay perfiles con
    límites, y el orden lo pone Claude: **M25 fase 4 (push-to-talk), las mediciones de M29, M29,
    M24 y M26**. El push-to-talk va primero porque el satélite usa su mismo camino (subir audio y
    transcribir con la cola de `VoiceNotes`).
  - *Investigado el 2026-11-28* (fuentes primarias, salvo donde se dice; sin medir todavía):
    - **Dónde corre**: el usuario quiere llevar las huellas y el TTS a su servidor de inferencia,
      con una **Intel Arc Pro B50** (16 GB, 70 W), que ahora no está disponible. Se mide en Windows
      (Ryzen 5 5600G y RTX 5060 Ti), y los tiempos de la RTX no predicen los de la B50. Eso abre
      otra decisión: el motor estaría en otra máquina que el daemon.
    - **TTS**: propuesta del usuario, Qwen3-TTS 0.6B con una voz diseñada antes. Encaja: los
      modelos son Apache-2.0 y hablan español; el diseño de voz solo existe en el de 1.7B y la
      clonación, en los Base (0.6B y 1.7B). Se diseña una vez con el grande y el pequeño clona esa
      voz sintética. El motor candidato es `qwentts.cpp` (MIT, GGML, streaming), con CUDA y Vulkan:
      la vía Vulkan es la de la B50, con incidencias abiertas en algunas GPU. Las cifras de
      terceros en otras Arc no sirven para la B50. Ningún texto oficial promete acento de España,
      y hay que oírlo. Alternativas: Piper es_ES (CPU; `davefx` y `sharvard`) y Chatterbox
      Multilingual **es-ES** (MIT, unos 3,2 GB), si el acento de Qwen no convence. Kokoro no
      ofrece una voz identificada como es-ES.
    - **Huellas**: modelos ONNX de 26–220 MB con `sherpa-onnx` u `onnxruntime`. Trampas: los
      exports de WeSpeaker no declaran la normalización de la media que necesitan, y algunos CAM++
      dan huellas que dependen de la duración. La GPU no se da por necesaria hasta medir la CPU.
    - **Palabra de activación**: openWakeWord solo admite inglés oficialmente, y sus modelos
      preentrenados son CC BY-NC-SA. LiveKit WakeWord (Apache-2.0) admite español y en su propia
      prueba, que puede favorecerle, detecta el 89 % con 0,5 falsas activaciones por hora, frente
      al 46 % de openWakeWord. **Para entrenar genera las voces en LiveKit Cloud** (cuenta y
      cuota); la detección es local. Falta ver si se puede entrenar con voces locales.
    - **Satélite**: `wyoming-satellite` está en desuso. Su sucesor, `linux-voice-assistant`, se
      declara experimental y habla el protocolo de ESPHome con Home Assistant, no con `stratumd`.
  - *Mediciones del 2026-11-28* (Windows, RTX 5060 Ti y Ryzen 5 5600G; código de opencode con
    `nan/deepseek-v4-flash`, revisado y recalculado por Claude; las cifras no valen para la B50):
    - **Voz de respuesta: el usuario eligió de oído la voz C** (hombre adulto, tranquilo y grave;
      semilla 11), diseñada con Qwen3-TTS 1.7B VoiceDesign. Por defecto se clona con el **0.6B Base
      y la transcripción (ICL)**. Juntando las cuatro voces, da el mismo WER con Canary que el
      1.7B (0,62 %; Piper, 2,1–2,5 %), con 1 GB menos de VRAM. Medido con la voz A: el primer byte
      llega a los 44 ms, pero lo audible empieza a los 462 ms (p95: 787), porque el audio empieza
      con unos 420 ms de silencio. RTF: 0,32. La **voz C** tiene más silencio y tarda más: 582 ms
      (p95: 1.129). Simulado con sus llegadas reales, recortarlo y guardar **300 ms de audio antes
      de reproducir** lo deja en 425 ms (p95: 654) sin cortes en 60 peticiones; sin búfer, 25 de 60
      se cortan (hasta 162 ms). El 1.7B tuvo además una pausa aislada de 238 ms.
    - **Huellas: CAM++ zh-en en CPU, provisional** (Apache-2.0; 24 ms para 3 s con 4 hilos; no
      hace falta GPU). A igualdad de invitados aceptados (1 %, con el umbral puesto en test: solo
      para comparar), reconoce al miembro en el 90,5 % de las pruebas, y WeSpeaker R293, diez veces
      más lento, en el 92,2 %. Con 1,5 s y la tele a 5 dB falla cerca del 40 %: se decide con la
      orden entera, no solo con «Calíope», y en caso de duda es un invitado. El umbral no se
      traslada: puesto al 1 % en 20 personas, en otras 20 dio un 0,5 % (CAM++) y un 3,6 %
      (WeSpeaker). Son audiolibros, casi siempre con la misma grabación: **el umbral se fija con
      voces de casa y el reSpeaker antes de dejar leer datos personales por voz**.
    - **Palabra de activación: funciona, pero salta sola demasiado para usarla sin más.**
      Entrenada con LiveKit WakeWord 2.1.3 y 1.650 audios sintéticos. Probada el 2026-11-29 con 106
      «Calíope» sueltas de voces sintéticas no vistas y 23,6 h de habla real leída en español que
      no está en el entrenamiento. Con el umbral de fábrica (0,5) detecta el 99 % en limpio, el
      88 % con tele a 5 dB y el 90 % en una sala simulada a 3 m con tele, y salta sola **0,72
      veces por hora** (IC 95 %: 0,42–1,16; con música, 1,3). Con 0,65, elegido en otras 23,4 h (0,04/h
      allí), detecta el 99, el 75 y el 83 %, y salta **0,30** (0,12–0,61). Ningún umbral da a la vez
      menos de 0,1 por hora y buena detección con ruido. Entre las palabras parecidas, la activan
      «alíope», «talíope», «¿Cali o Pepe?», «cállate, Pepe» y «Cleopatra». Coste: un 1,2 % de
      un núcleo del Ryzen (no predice la Raspberry Pi). Falta la prueba con el reSpeaker y voces de casa.
    - **Segunda comprobación con Canary: descartada (2026-11-29).** Se midió en 61,1 h nuevas de
      audiolibros y 210 audios con voces sintéticas separadas de las de elegir. Con la mejor
      combinación elegida en dev, Canary deja 8 falsas en limpio y 7 con música (0,13 y 0,11/h),
      pero con ruido rechaza «Calíope» buenas: detecta el 56 % con tele a 5 dB y el 51 % lejos.
      Subir el umbral del detector a 0,80, sin Canary, da menos falsas (3 y 4) y detecta más (66 y
      70 %). Ese 0,80 sale de mirar la prueba: sirve para comparar, no como valor final.
    - **Nuevo entrenamiento, todo en local (2026-11-30): hay un candidato, D1, pero aún no sirve.**
      Solo 9 de los 168 fragmentos de habla negativa del entrenador eran en español. Se probaron
      siete entrenamientos: un control con la receta original (B1) y dos semillas de cada receta
      (más español; además, 120 voces locales de Qwen; y además, más ruido). «¿Cali o Pepe?»,
      «alíope» y «talíope» no se añadieron como negativos: chocan con la palabra. D1 (más español
      y voces locales) y su umbral (0,66) se eligieron en dev, y se probaron una vez con 40,1 h y
      360 audios sintéticos nuevos, frente al modelo anterior (A0) con 0,75:
      - *Detección*, A0 → D1: limpio, 90,0 → 92,5 %; tele a 5 dB, 60,8 → 78,9 %; lejos,
        61,4 → 77,8 %. **Casi toda la mejora está en las voces de Qwen**, el motor de las voces
        locales de entrenamiento. En Piper, Helena y Kokoro (10 grupos de voz) no hay diferencia
        clara: +1,7 puntos con tele a 5 dB (IC 95 %: −1,7 a 5,0) y +1,7 lejos (−3,3 a 7,5).
      - *Falsas activaciones por hora*, limpio / música: D1, 0,175 / 0,225; A0, 0,200 / 0,299. La
        diferencia no es concluyente y **ninguno demuestra menos de 0,1**. En limpio, 4 de las 7 de
        D1 son de frases con «galeotes».
      - *La receta no es estable*: D2, igual que D1 salvo la semilla, queda por debajo de A0 en dev.
        Dar más peso al español, sin más cambios, no mostró una mejora (C1 y C2 quedan por debajo
        de A0 y B1). Además, todo salía de Common Voice: el entrenador descartó FLEURS.
      - Los datos de la prueba ya se han visto: no sirven como prueba final de otra versión.
    - **Siguiente: voces reales con el reSpeaker**, antes de entrenar más. Se graba el audio
      original, con permiso de cada persona y en dos momentos distintos, y horas de tele y vida
      normal sin decir «Calíope». Con las mismas grabaciones se comparan D1, A0 y B1. Una parte
      sirve para fijar el umbral y otra, separada, para probarlo.
  - *Nombre de la palabra de activación*: el usuario pidió uno poco común y fácil de pronunciar.
    Se busca el de 3 o 4 sílabas, con unos 6 fonemas o más, con vocales distintas y que no salga en
    la tele, las noticias ni la conversación de casa. Los candidatos de Claude eran *Estrato*,
    *Calíope*, *Cobalto* y *Amaru*. Se descartaron *Dot* (corto y se confunde con «dos»), *Calima*
    (sale en los avisos de AEMET), *Alexa* y los nombres de la familia. **Elegida por el usuario el
    2026-11-28: «Calíope»**. Es la que se entrena y se mide; las otras solo se retoman si falla.

### 23.12 Fuera, por ahora

Proactividad libre (la acotada, condiciones declaradas que solo avisan, es M22), voz, el escritorio del propio host (§13.6), ejecución con la máquina apagada
o en una nube, multiusuario (salvo la casa de M29) y tomar el control de la caja desde Dot.

### 23.13 Preguntas abiertas

- **A1. Dot y Desktop.** *Resuelta 2026-10-29*: son productos distintos. Dot acompaña en el día
  a día (`companion`); Desktop es la app para trabajar en local (`assistant`), y cada uno tiene su
  memoria (§23, introducción). Cierra §15.1.4: Dot no es el modo compacto de Desktop.
- **A2. Red de la caja.** *Resuelta 2026-10-29*: salida a la red **por defecto** (sin ella el
  navegador de la caja no sirve), con un ajuste para quitarla (`box.network: false` → `--network
  none`; se aplica al recrear la caja en su siguiente `start`). Bloquear solo la LAN o el host, o
  una lista de dominios, queda para más adelante.
- **A3. Concesiones con caducidad** («permitir N minutos») frente a `allow-all` de sesión, y cómo
  se muestran en Dot. *Resuelta 2026-11-01*; se implementa en **M17**, cuyos conectores son lo
  primero que la pide:
  - **Qué es**: una tercera respuesta a una aprobación, junto a «una vez» y `allow-all`: permitir
    durante **10, 30 o 60 minutos** (valores fijos, no libres).
  - **Ámbito**: **una sesión y una pareja tool + target** (el `ConfirmRequest.target`; sin target,
    solo la tool). Nunca «todo»: para eso ya está `allow-all`. Para `exec`, un target entero es
    mucho; se acepta porque es lo mismo que hoy da `allow-all`, pero acotado en tiempo y target.
  - **Dónde no vale** (como `allow-all`, `protocol/resolve.ts`): solicitudes `forced`,
    `confirm-always`, `confirmPhrase`, y los vetos (entorno, read-only, `onlyTarget`, plugins), que
    ninguna aprobación levanta. En la sesión de una **rutina** no se ofrece ni se acepta: programado
    no rebaja ninguna política (§23.5).
  - **Dónde vive**: en memoria del **anfitrión** de la sesión (junto a `PendingInteractions`), con
    reloj monotónico; la caducidad se comprueba en cada confirmación. No se guarda en disco, no
    sobrevive a un reinicio y **no viaja en un traspaso** (el DTO de M10 no lleva autoridad).
  - **Autoridad**: concederla es resolver una aprobación, así que exige la clave de aprobador y,
    en Dot, la confirmación nativa, que muestra la duración. **Revocarla solo resta**: basta
    `control`. Dot lista las concesiones vigentes de la sesión (tool, target, minutos que quedan)
    con un botón de revocar; la CLI, en `/permissions` o equivalente.
  - **Traza**: la concesión es una decisión del runtime (`TraceScope.runtime`) con duración y
    caducidad; cada llamada que pasa por ella, también, para que el `/auditor` distinga «aprobada
    por concesión» de «aprobada».
- **A4. Rutinas.** *Resuelta 2026-10-31*: **una sesión propia por rutina**, de larga vida en el
  daemon (como la del `companion`, §23.3): cada vencimiento es un run en ella, así que la rutina
  ve sus ejecuciones anteriores (compactadas por M11) y sus fallos o aprobaciones caducadas no
  ensucian la conversación principal. Es del preset `companion`: su misma caja y su misma memoria
  (§23.6). Al chat principal **no vuelve nada a su contexto**: el resultado llega como
  notificación en Dot con el resumen (la respuesta final del run, redactada) y un enlace a la
  sesión de la rutina. Que el asistente principal pueda leer lo que hizo una rutina queda para
  más adelante.
- **A5. Docker en Windows**. *Resuelta 2026-10-29*: **Podman preferido** (no necesita un servicio
  en Linux; en Windows y macOS usa su `podman machine`) y Docker como alternativa
  (`box.runtime: auto | podman | docker`; `auto` prueba Podman y luego Docker).
- **A6. Capturas en la traza.** *Resuelta 2026-10-30*: por defecto, **solo metadatos** (tamaño,
  dimensiones, hash, paso). Con `trace.screenshots: true`, leído **solo de la config global**
  (un proyecto no puede activarlo), los PNG se guardan junto a la traza de la sesión y el
  `/auditor` los muestra. Ni con la opción van a logs, a la memoria de sesión ni al protocolo.
- **A7. Modelo con visión.** *Resuelta 2026-10-30*: **solo declarada**, en los ajustes por modelo
  (`providers.<p>.models.<id>.vision: { coordinates: "pixels" | "norm1000" }`); sin ella no hay
  visión, ni descubierta por `/models` ni sondeada. Si el modelo activo no la tiene, las `screen_*`
  **no se registran** (falla cerrado) y el `companion` sigue con `exec` en su caja; Dot lo avisa en
  el panel de la caja, su selector de modelo marca los que tienen visión, y la pantalla en vivo
  se sigue viendo.
- **A8. Modelos `norm1000` y objetivos pequeños** (abierta 2026-10-30, de la medición de M15): con
  `qwen3.6` y `gemma4` el reescalado es correcto pero fallan en controles pequeños (radios,
  checkbox, nombres cortos de enlace). Opciones: una tool de zoom (recortar y ampliar una zona antes
  de hacer clic), capturas a más resolución para esos modelos, o recomendar solo modelos medidos.
  Decidir con datos, no suponer que un modelo `norm1000` sirve porque localiza bien en el spike.
  *Resuelta 2026-11-01*: **tool de zoom y, por debajo del criterio, solo modelos medidos**.
  `screen_zoom { x1, y1, x2, y2 }` recorta y amplía (hasta 4×) una zona sin actuar, y
  `screen_click { zoom: true }` toma el punto sobre la imagen ampliada; Stratum lo traduce
  (`.claude/docs/box.md`). Medido contra NaN, formulario de §23.9: `qwen3.6` pasa de 0/6 a
  **5/10**. Usa el zoom en todas las pasadas, pero sigue localizando mal dentro de la imagen
  ampliada (puntos pegados a la esquina) y, cuando falla, se pasa a `exec`. `glm5.3-flash` sigue
  igual con el prompt nuevo (3/3, 8–10 tools). Como no llega a 8/10, el criterio `norm1000` de M15
  se sustituye: **para computer use solo se recomiendan los modelos medidos** (hoy, `glm5.3-flash`
  en píxeles), y declarar `vision` en otro modelo sigue funcionando, bajo la responsabilidad de
  quien lo declara. La medición de M15 se repitió quitando un artefacto del bucle: tras cada
  `pkill`, Chromium abría con la burbuja «Restore pages?» encima de la esquina superior derecha.
- **A9. Aprobar desde Telegram** (M18). *Resuelta 2026-11-04*:
  - **Autoridad**: el canal tiene **la misma que Dot en el equipo** (decidido por el usuario). Es un
    aprobador: la autoridad la tiene el daemon por el canal emparejado, no el mensaje ni el bot. La
    carrera con otro aprobador se decide igual, solo en `PendingInteractions.settle`.
  - **De momento basta con el botón** (decidido por el usuario); los códigos o un segundo paso
    llegan después.
  - **Lo que nunca se aprueba desde Telegram** (decidido por Claude, por ser solo un botón, sin
    confirmación nativa ni frase): las solicitudes `forced` (también `propose_routine`), las
    `confirm-always` (`git push --force`), las que piden `confirmPhrase` (entornos de producción) y
    las concesiones con caducidad (§23.13 A3). El mensaje las enseña y dice que se resuelven en Dot.
    Denegar sí vale siempre: solo resta.
  - **Qué enseña el mensaje**: lo mismo que la tarjeta de Dot, redactado (tool, target, resumen,
    riesgo), sin secretos ni la salida de las tools.
- **A10. Conectores con secretos** (M20). *Resuelta 2026-11-11 por el usuario: (a), la caja de
  conectores aparte*, donde corren todos los conectores (M20, *Dónde corre*). En la caja
  compartida el agente tiene `sudo`, así que leería el token de un conector, y la confirmación de
  sus acciones no serviría de nada (M20, *Por qué la caja…*). Las opciones eran:
  - **(a) Una caja de conectores aparte** (`stratum-box-<n>-connectors`): misma imagen, sin `exec`
    del agente, sin su volumen, con salida a la red y los secretos solo ahí. Los inyecta el daemon
    al lanzar el conector, desde un fichero privado como `telegram.json`. Mantiene el «dentro de una
    caja» y deja la autoridad en la confirmación. *Recomendada.*
  - **(b) En el anfitrión** solo los conectores con secretos: más simple, pero corren con los
    permisos de la persona.
  - **(c) Aceptarlo**: el token está al alcance del agente y de cualquier contenido que lo
    manipule. No lo recomiendo para Home Assistant, que abre puertas y apaga cosas.

  Haga falta o no, el secreto nunca pasa por el webview, la config, los logs, la traza ni el
  protocolo. *Corregido 2026-11-12 por el usuario*: se teclea solo en la CLI
  (`stratum connectors setup`), no en una ventana nativa de Dot (M20, *Secretos*).
- **A11. ADIF sin API pública** (M20). *Resuelta 2026-11-11*: ADIF queda fuera; retrasos, vías y
  cancelaciones salen del tiempo real de Renfe. Las opciones que había eran:
  - usar los *endpoints* internos de su web, marcado como no oficial: puede romperse sin aviso y
    hay que revisar sus condiciones de uso;
  - posponerlo hasta que ADIF publique una API;
  - cubrir lo esencial (retrasos y vías) con el tiempo real de Renfe.

  *Recomendado*: verificar primero qué cubre Renfe y decidir después.
