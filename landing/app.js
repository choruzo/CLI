/* Stratum CLI — landing estilo terminal.
 *
 * Fuentes de datos, en orden:
 *   1. data/commits-data.js  — snapshot generado por refresh-commits.ps1 (commits con +/-, tags, PRs)
 *   2. api.github.com        — commits más recientes que el snapshot (sin +/-), si responde
 *   3. registry.npmjs.org    — versión publicada de stratum-cli, si responde
 * Si la red falla, la página se pinta entera con el snapshot.
 */

"use strict";

const REPO = "choruzo/CLI";
const NPM_PKG = "stratum-cli";
const PROJECT_START = "2026-05-27";
const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ═══ Datos del proyecto ═══════════════════════════════════════════════════ */

const MILESTONES = [
  { id: "H0", title: "Scaffolding", date: "2026-05-27", track: "cli", status: "done",
    body: ["package.json, tsconfig, tsup (ESM + CJS), Vitest y Commander.js."] },
  { id: "H1", title: "Core Agent Loop", date: "2026-05-28", track: "cli", status: "done",
    body: ["ProviderRouter, streaming SSE con StreamBuffer, ReactLoop, ToolRegistry y la UI Ink."] },
  { id: "H2", title: "Memoria · capa 1", date: "2026-06-11", track: "cli", status: "done",
    body: ["STRATUM.md global y de proyecto en el system prompt, compresión de contexto al 80 %, stratum init."] },
  { id: "H2.5", title: "Init estilo opencode", date: "2026-06-11", track: "cli", status: "done",
    body: ["INITIALIZE_PROMPT como comando-plantilla, glob/list/grep, read_file numerado, bloque <env>.", "F7 (ago): tool question — tanda única de preguntas al usuario."] },
  { id: "H3", title: "Tools completas", date: "2026-06-11", track: "cli", status: "done",
    body: ["edit_file con unified diff, web_search (DDG + Tavily con RRF), web_fetch HTML→markdown, confirmación destructiva."] },
  { id: "H3.5", title: "Provider & Model UX", date: "2026-06-12", track: "cli", status: "done",
    body: ["Asistente stratum provider add, /model y /config_provider."] },
  { id: "H4", title: "Cliente MCP", date: "2026-06-15", track: "cli", status: "done",
    body: ["McpManager con heartbeat y backoff, auto-registro mcp__server__tool, /tools."] },
  { id: "H4.1", title: "MCP gestionado y lazy", date: "2026-06-16", track: "cli", status: "done",
    body: ["Carpeta ~/.stratum/mcp/ que instala una vez y lanza node directo; arranque lazy en background."] },
  { id: "H5", title: "Memoria · capas 2 y 3", date: "2026-06-16", track: "cli", status: "done",
    body: ["decisions.json + índice semántico sqlite-vec con embeddings ONNX locales y fallback JS."] },
  { id: "H6", title: "Multi-provider", date: "2026-06-18", track: "cli", status: "done",
    body: ["Ollama, vLLM, llama.cpp y LiteLLM; fallback automático por orden y health check en la barra."] },
  { id: "H7", title: "Plan & Execute", date: "2026-06-19", track: "cli", status: "done", release: "v0.2.0",
    body: ["Tres fases en un solo turno: explorar en solo lectura, aprobar el plan y ejecutarlo con checklist vivo."] },
  { id: "H8A", title: "Delegación a subagentes", date: "2026-06-20", track: "cli", status: "done",
    body: ["delegate_task con contexto aislado, router propio por hijo y profundidad 1."] },
  { id: "H8B", title: "Subagentes robustos", date: "2026-08-20", track: "cli", status: "done",
    body: ["Presupuesto de tokens, persistencia en .stratum/subagents/ y reanudación sin reejecutar."] },
  { id: "H8C", title: "Subagentes en paralelo", date: "2026-08-21", track: "cli", status: "done",
    body: ["Semáforo + mutex, árbol vivo <AgentTree>, inspector /subagents y detección de conflictos."] },
  { id: "H9", title: "SSH nativo", date: "2026-08-27", track: "cli", status: "done",
    body: ["ssh2 puro Node: pool, TOFU de host keys, jump hosts, SFTP y auditoría. 77 tests contra un servidor SSH real en proceso."] },
  { id: "H10", title: "Cierre de la UI base", date: "2026-08-27", track: "cli", status: "done",
    body: ["8 /comandos nuevos, historial de input, <FatalError>, progreso de /init y panel de arranque MCP."] },
  { id: "H11", title: "Disciplina operativa", date: "2026-09-12", track: "cli", status: "done", release: "v0.3.0",
    body: ["Work routing, guardas por capas (hard-deny no configurable) y tool todo con staleness."] },
  { id: "H12", title: "Skills y riesgo del cambio", date: "2026-09-12", track: "cli", status: "done",
    body: ["Registro de skills (índice barato, cuerpo bajo demanda) y aviso de cambio grande a las 400 líneas."] },
  { id: "H13", title: "TDD estricto y panel de cambios", date: "2026-09-12", track: "cli", status: "done",
    body: ["test_evidence valida el ciclo RED → GREEN, +N/−M del working tree en la barra y contabilidad honesta de tokens."] },
  { id: "H14", title: "Transversales de prompting", date: "2026-09-12", track: "cli", status: "done",
    body: ["Saneado de GIT_DIR heredado, opciones con token opaco en question, contrato de identidad y guías por puntero."] },
  { id: "H15", title: "Perfiles de agente", date: "2026-09-14", track: "cli", status: "done", release: "v0.4.0",
    body: ["@perfil para delegar, /agent para activarlo como principal, stratum agents list y badge ◆ en la barra."] },
  { id: "H16", title: "Ejecución unificada", date: "2026-09-15", track: "cli", status: "done",
    body: ["Tool exec con targets local y ssh:<alias>, auditoría universal en exec-audit.jsonl y redacción de secretos no desactivable.", "El exit code real en Windows sale de un gancho de PowerShell."] },
  { id: "D0", title: "Scaffolding y sidecar SEA", date: "2026-09-21", track: "desktop", status: "wip",
    body: ["Tauri + core de la CLI empaquetado como binario Node SEA, canal local autenticado por token."] },
  { id: "D1", title: "Chat de asistente", date: "2026-09-21", track: "desktop", status: "done",
    body: ["IPC seguro con tramas validadas por Zod, turnos que siempre terminan y guardan, confirmaciones con timeout."] },
  { id: "D2", title: "Workspace aislado", date: "2026-09-22", track: "desktop", status: "wip",
    body: ["inputs/, outputs/ y scratch/ por conversación; confinamiento que falla cerrado (symlinks, UNC, junctions)."] },
  { id: "D3", title: "Retención", date: "2026-09-22", track: "desktop", status: "wip",
    body: ["Compresión a tar.gz verificada por sha256 y purga por antigüedad; nunca toca una conversación abierta."] },
  { id: "D4", title: "Conversaciones múltiples", date: "2026-09-23", track: "desktop", status: "wip",
    body: ["Sidebar, transcript visible separado del historial, cola de turnos concurrentes y checkpoints tras cada tool."] },
  { id: "H17", title: "Entornos y blast radius", date: "2026-09-23", track: "cli", status: "current", release: "v0.5.0",
    body: ["Entornos por target con política, plan obligatorio y confirmación tecleando el nombre; solo afectan a lo que cambia algo.", "Modo read-only inapelable, perfil de sesión (code, infra, full) y badges de contexto en la barra."] },
  { id: "D5", title: "Ajustes y ProviderWizard", date: "2026-09-23", track: "desktop", status: "wip",
    body: ["Panel de Ajustes sobre el .stratumrc.json global, compartido con la CLI: secretos enmascarados, guardado con detección de conflictos y aviso si el fichero cambia fuera."] },
  { id: "D6", title: "Integración con el SO y build", date: "2026-09-24", track: "desktop", status: "done",
    body: ["Atajo global, notificaciones nativas y onboarding; pipeline de CI que produce .msi, .exe, .deb y .AppImage."] },
  { id: "D7", title: "Pulido", date: "2026-09-25", track: "desktop", status: "done", release: "desktop 0.3.0",
    body: ["Ventana frameless, razonamiento del modelo visible, animaciones y accesibilidad, tests E2E y auto-update firmado."] },
  { id: "M0–M2", title: "Stratum Protocol y stratumd", date: "2026-10-12", track: "dot", status: "done",
    body: ["SessionHost como raíz única de una sesión, contrato v1 del Stratum Protocol con schemas Zod y cliente Node.", "stratumd: un daemon por usuario, solo por named pipe o unix socket (sin TCP), que aloja sesiones que sobreviven a su terminal."] },
  { id: "M3–M5", title: "Anfitriones pares, aprobaciones y pausa", date: "2026-10-13", track: "dot", status: "done",
    body: ["chat y run se publican en el daemon si lo hay; stratum ps --watch las lista todas.", "Centro de aprobaciones con clave de aprobador separada del token: gana la primera respuesta y la terminal retira su prompt.", "Pausa cooperativa en el siguiente punto seguro, nunca a mitad de una tool."] },
  { id: "M6–M8", title: "Stratum Dot: cockpit, chat y Approval Center", date: "2026-10-15", track: "dot", status: "done",
    body: ["App Tauri con cliente nativo del protocolo en Rust (dot-link): lista de sesiones, Activity, bandeja e instancia única.", "New chat sobre sesiones del daemon; aprobaciones, preguntas y planes con la autoridad en otra conexión nativa."] },
  { id: "M9–M10", title: "Endurecimiento y continuidad", date: "2026-10-16", track: "dot", status: "done", release: "dot 0.1.0 β",
    body: ["Confirmación nativa de cada resolución sensible, identidad del par verificada por el SO en el lado de Dot e IPC privado.", "Una sesión viva de chat pasa al daemon con el mismo id y contexto: /detach, stratum detach, stratum attach."] },
  { id: "M11–M12", title: "Conversación duradera y Desktop al protocolo", date: "2026-10-23", track: "dot", status: "done", release: "v0.9.0 · desktop 0.5.0",
    body: ["Las sesiones del daemon guardan su conversación entera, compactan lo antiguo a una memoria de sesión con procedencia y sobreviven a un reinicio.", "Stratum Desktop deja su sidecar: es un cliente de stratumd, hermano de la CLI y de Dot, con el asistente embebido como agente."] },
  { id: "M13–M16", title: "Dot como asistente: caja, computer use y rutinas", date: "2026-11-03", track: "dot", status: "done", release: "v0.12.0 · dot 0.2.0 β",
    body: ["companion: el asistente de Dot, con memoria propia y exec solo dentro de su caja (Podman o Docker), vetado fuera antes de cualquier aprobación.", "Computer use en el escritorio virtual de la caja, solo con modelos de visión declarada, y rutinas programadas que el agente propone y tú apruebas."] },
  { id: "M17–M18", title: "Conectores, memoria y Telegram", date: "2026-11-05", track: "dot", status: "done", release: "v0.13.0 · dot 0.3.0 β",
    body: ["Concesiones de aprobación de 10, 30 o 60 minutos, conectores MCP propios del companion e inspector de su memoria en Dot.", "El asistente en Telegram: la misma conversación que en Dot, por long polling desde el daemon, con aprobaciones por botones y nunca lo forzado."] },
  { id: "M19", title: "Memoria estructurada", date: "2026-11-08", track: "dot", status: "done", release: "v0.15.0",
    body: ["Recuerdos del asistente por secciones, búsqueda en sus conversaciones y dreaming, que propone cambios.", "El agente corrige o retira lo que ya no es cierto; cada cambio se guarda y se deshace."] },
  { id: "D8", title: "Modo Código", date: "2026-11-11", track: "desktop", status: "done", release: "desktop 0.11.0",
    body: ["El conmutador Chat | Código: sesiones del agente de código sobre un proyecto real, con cambios git, deshacer turnos y procesos en segundo plano."] },
  { id: "M20–M23", title: "Conectores propios, vigilantes y siempre listo", date: "2026-11-21", track: "dot", status: "done", release: "v0.16.0 · dot 0.4.0 β",
    body: ["Conectores propios en una caja aparte: tiempo, transporte, Home Assistant, Google y Grocy.", "Recordatorios, vigilantes que comprueban sin modelo, stratum doctor, avisos de degradación y auto-update de Dot."] },
  { id: "M25", title: "Notas de voz en local", date: "2026-11-28", track: "dot", status: "done", release: "v0.17.0 · dot 0.4.1 β",
    body: ["Canary-1B-v2 transcribe en tu equipo las notas de Telegram y las que grabas en Dot; el audio ni sale ni se guarda."] },
  { id: "M24", title: "Medir al asistente", date: "2026-12-25", track: "dot", status: "done", release: "v0.19.0",
    body: ["24 escenarios del día a día con un daemon temporal y servicios de prueba: casa, calendario, correo, tiempo, transporte y despensa.", "stratum eval run --repeat exige acertar todas las repeticiones y desglosa los resultados por área."] },
  { id: "M26", title: "Documentos", date: "2026-12-26", track: "dot", status: "done", release: "v0.20.0 · dot 0.6.0 β",
    body: ["Hasta diez archivos por lote desde Dot o Telegram: PDF, Office y OpenDocument leídos dentro de la caja, con OCR local para los escaneos.", "Informes en XLSX, DOCX y PDF, versiones recuperables y Google Drive como fuente; cada entrega se confirma."] },
  { id: "PL", title: "Plugins y sesiones compartidas", date: "2026-12-26", track: "desktop", status: "done", release: "v0.21.0 · desktop 0.13.0",
    body: ["Los plugins aportan herramientas, comandos, perfiles, skills y paneles, los mismos en la terminal y en Desktop Código.", "stratum run --background y stratum chat --daemon siguen al cerrar la terminal, y /desktop pasa un chat en reposo a Código."] },
  { id: "CLI 0.22", title: "Arranque, conectores y razonamiento", date: "2026-12-27", track: "desktop", status: "current", release: "v0.22.0 · desktop 0.14.0",
    body: ["La CLI carga cada comando cuando lo necesitas. Desktop agiliza los historiales largos y permite elegir el razonamiento de cada modelo.", "Activa los conectores por separado para Chat y Código. Grocy ya puede crear recetas con tu aprobación."] },
  { id: "M29", title: "Dot para la casa", date: "pendiente", track: "dot", status: "next",
    body: ["Varias personas, cada una con su conversación y su memoria, y un satélite de voz con palabra de activación."] },
  { id: "H18", title: "Tools de diagnóstico", date: "pendiente", track: "cli", status: "next",
    body: ["net_probe, sys_inspect, log_query y service_status."] },
  { id: "H19", title: "Diagnóstico verificado", date: "pendiente", track: "cli", status: "next",
    body: ["Tool diagnosis, perfiles de triaje y .stratum/incidents/."] },
  { id: "H20", title: "Cloud y virtualización", date: "pendiente", track: "cli", status: "next",
    body: ["Wrappers cloud y de virtualización, contexto activo en la barra."] }
];

// `match` elige los commits que se cuentan en la tarjeta; sin él, los del hito (`Hito N`).
const NEWS = [
  { id: "v0.22 · desktop 0.14.0", title: "Chat más rápido y conectores en Desktop", date: "2026-12-27", match: /CLI 0\.22\.0|arranque|historiales largos|conectores en Chat/i, since: "2026-12-26T21:15",
    text: "La terminal abre el chat más rápido. Desktop mejora los temas claro y oscuro y el desplazamiento por conversaciones largas. Puedes elegir cuánto razona cada modelo y activar distintos conectores en Chat y Código. Grocy crea recetas con tu aprobación.",
    pre: "❯ npm install -g stratum-cli@latest\n❯ stratum --version\n0.22.0",
    href: "./guias.html#desktop-configuracion", more: "configurar Desktop →" },
  { id: "v0.21 · desktop 0.13.0", title: "Plugins con paneles y trabajo que sigue sin la terminal", date: "2026-12-26", match: /plugins y sesiones|CLI 0\.21\.0|ps --watch|sessions\.extensions/, since: "2026-12-26T13:00",
    text: "Los plugins pueden aportar herramientas, comandos, perfiles, skills y paneles, y se ven igual en la terminal y en Desktop Código: tablas, diferencias, progreso y formularios. Los de un proyecto no cargan hasta que los autorizas. Una tarea puede seguir en el daemon al cerrar la terminal, y /desktop pasa un chat en reposo a Código con su carpeta y su historial. Además, @fichero con Tab, /theme y /reasoning.",
    pre: "❯ stratum run --background \"revisa los tests\"\n❯ stratum plugin add <paquete-npm>\nStratum_0.13.0_x64-setup.exe · paneles con stratum-cli ≥ 0.21",
    href: "#desktop", more: "qué hace Desktop →" },
  { id: "v0.20 · dot 0.6.0 β", title: "El asistente lee tus documentos y prepara informes", date: "2026-12-26", match: /\(?m26\)?|Dot 0\.6\.0/i, since: "2026-12-25T22:40",
    text: "Arrastra hasta diez archivos a Dot o mándalos por Telegram: lee PDF, Office y OpenDocument, compara versiones y cita la página, el párrafo o la celda. Los escaneos pasan por un OCR local. Genera XLSX, DOCX y PDF, y cada entrega la confirmas tú. Google Drive puede ser la fuente de un informe que se rehace al cambiar; esa integración se ha probado con respuestas simuladas, aún no con una cuenta real.",
    pre: "❯ stratum connectors setup drive --client-file cliente.json\nStratum.Dot_0.6.0_x64-setup.exe · documentos con stratum-cli ≥ 0.20",
    href: "#dot", more: "qué hace Dot →" },
  { id: "v0.19", title: "El asistente, medido en su día a día", date: "2026-12-25", match: /m24|\((eval|agent|providers|memory|connectors|skills|daemon)\)/i, since: "2026-12-25T11:00",
    text: "24 escenarios con un daemon temporal, reloj simulado y servicios de prueba comparan modelos en casa, calendario, correo, tiempo, transporte y despensa. El agente deja de repetir la misma lectura, y el esfuerzo de razonamiento se configura por modelo.",
    pre: "❯ stratum eval run --repeat 3",
    href: "./control.html#eval", more: "cómo se evalúa →" },
  { id: "v0.18 · desktop 0.12.0 · dot 0.5.0 β", title: "Dot se rediseña y Desktop hace más sin la terminal", date: "2026-12-25", match: /\((desktop|dot|cli|desktop,cli|pilot)\)/, since: "2026-12-01T00:00",
    text: "Dot estrena cinco secciones siempre a la vista, una agenda con recordatorios, rutinas y vigilantes, y aprobar desde el propio chat. Desktop permite 10, 30 o 60 minutos al aprobar, edita más ajustes y los devuelve a su valor por defecto, y suma /init, recargar los MCP y el panel de subagentes. En la CLI, pegar un texto largo ya no pierde trozos y el chat parpadea menos.",
    pre: "❯ stratum config unset <clave> --global\nStratum_0.12.0_x64-setup.exe · necesita stratum-cli ≥ 0.18\nStratum.Dot_0.5.0_x64-setup.exe · va con stratum-cli 0.18",
    href: "#dot", more: "qué hace Dot →" },
  { id: "v0.17 · dot 0.4.1 β", title: "Háblale al asistente", date: "2026-11-28", match: /\((voice|dot|daemon)\)/, since: "2026-11-25T00:00",
    text: "Notas de voz transcritas en tu equipo con Canary-1B-v2, desde Telegram o manteniendo Ctrl+Alt+D en Dot: el audio no sale ni se guarda. Y Home Assistant a fondo: por qué no saltó una automatización, avisos y automatizaciones que el asistente propone y tú apruebas viendo el YAML entero.",
    pre: "❯ stratum voice download\n❯ stratum voice status",
    href: "#dot", more: "qué hace Dot →" },
  { id: "v0.16 · dot 0.4.0 β", title: "El asistente conoce tu día y avisa solo", date: "2026-11-21", match: /M2[0-8]|\((connectors|watches|reminders|doctor|dot|daemon)\)/, since: "2026-11-11T17:00",
    text: "Conectores propios en una caja aparte: tiempo, trenes, transporte de Madrid, Home Assistant, Google y Grocy. Recordatorios y vigilantes que comprueban sin gastar modelo, stratum doctor para saber qué falla, y Dot se actualiza solo.",
    pre: "❯ stratum connectors list\n❯ stratum watches list\n❯ stratum doctor",
    href: "#dot", more: "qué hace Dot →" },
  { id: "v0.15 · desktop 0.11.0", title: "Desktop programa, y la memoria del asistente se ordena", date: "2026-11-11", match: /M19|\((desktop|memory|cli|ui|question|providers)/, since: "2026-11-06T19:00",
    text: "Desktop estrena el modo código: sesiones del agente de código en una carpeta de proyecto, con perfil, solo lectura, cambios git, deshacer turnos, procesos en segundo plano y /btw. El agente tiene su propio navegador, sin interfaz y sin puertos, para comprobar su trabajo en la app real. La memoria del asistente va por secciones, busca en sus conversaciones y el dreaming propone cambios que solo se aplican si tú quieres.",
    pre: "❯ stratum memory dream\n❯ stratum memory proposals list\nStratum_0.11.0_x64-setup.exe · necesita stratum-cli ≥ 0.15",
    href: "#desktop", more: "qué hace Desktop →" },
  { id: "v0.14 · desktop 0.10.0", title: "Desktop edita sus ajustes y vuelve la trayectoria", date: "2026-11-06", match: /\((desktop|config)\)/, since: "2026-11-05T18:00",
    text: "Ajustes edita el .stratumrc.json global como stratum config, por niveles: lo inocuo se guarda al momento, lo que cambia lo que el agente puede hacer pide una ventana nativa de confirmación y lo que ejecuta código sigue solo en la CLI. Vuelve el panel de trayectoria (Ctrl+J), las carpetas sin uso se archivan a los 7 días y se eliminan a los 5 meses, y se aprueba, se contesta y se decide desde Desktop, con la memoria global del asistente a la vista.",
    pre: "❯ stratum config list --global --json\nStratum_0.10.0_x64-setup.exe · necesita stratum-cli ≥ 0.14",
    href: "#desktop", more: "qué hace Desktop →" },
  { id: "v0.13 · dot 0.3.0 β", title: "El asistente, también en Telegram", date: "2026-11-05", match: /M1[78]|\((channels|config|dot)\)/, since: "2026-11-03T21:00",
    text: "Empareja un chat privado y háblale al asistente desde el móvil: la misma conversación que en Dot, con fotos, imágenes de vuelta y aprobaciones, preguntas y planes por botones (lo forzado sigue solo en Dot). Además, concesiones de 10 a 60 minutos, conectores MCP e inspector de memoria del asistente, y Dot compacto con Ctrl+Alt+Space.",
    pre: "❯ stratum channels telegram setup\n❯ stratum channels telegram pair\nStratum.Dot_0.3.0_x64-setup.exe · necesita stratum-cli ≥ 0.13",
    href: "#dot", more: "qué hace y cómo instalarla →" },
  { id: "v0.12 · dot 0.2.0 β", title: "Dot estrena asistente, con su caja y sus rutinas", date: "2026-11-03", match: /M1[3-6]|\((companion|box|routines|dot)\)/, since: "2026-10-29T18:00",
    text: "El companion vive en Dot con su propia memoria y solo ejecuta dentro de una caja de Podman o Docker. Maneja el escritorio virtual de la caja con modelos de visión declarada, mientras lo ves en vivo, y corre rutinas programadas que solo existen si las apruebas.",
    pre: "❯ stratum box start\n❯ stratum routines add --name resumen --schedule \"0 8 * * *\" --prompt \"…\"\nStratum.Dot_0.2.0_x64-setup.exe · necesita stratum-cli ≥ 0.12",
    href: "#dot", more: "qué hace y cómo instalarla →" },
  { id: "desktop 0.8", title: "Imágenes en el chat de Desktop", date: "2026-11-03", match: /\((images|desktop)\)/, since: "2026-10-29T18:00",
    text: "Pega una imagen con Ctrl+V y el modelo la ve. /imagen convierte tu descripción en una petición al modelo de imágenes de tu provider, y el asistente acompaña sus explicaciones con gráficos y diagramas aislados, sin scripts.",
    pre: "❯ /imagen un zorro en acuarela al amanecer\n✓ outputs/zorro-acuarela.png · Abrir · Guardar como…" },
  { id: "v0.11", title: "Plugins que vetan y comandos que pasan a segundo plano", date: "2026-10-29", match: /^feat\((cli|tui|jobs|plugins)\)|plugins en proceso/, since: "2026-10-23T23:00",
    text: "Un plugin JS/TS puede vetar una llamada antes de las guardas o anotar lo que ve el modelo, nunca aprobar. Ctrl+B pasa un exec en curso a job sin matarlo. La TUI pinta cada tool por su intención (+N −M, líneas leídas), abre los subagentes en su ventana y estrena /btw y /context con desglose.",
    pre: "❯ npm i -g stratum-cli\n❯ stratum plugin list\n✗ exec · vetado por plugin guard-env" },
  { id: "v0.9–0.10", title: "Deshacer por turno y Desktop sobre stratumd", date: "2026-10-23", match: /\(desktop\)|feat\(protocol\)|\/undo|M1[12]/, since: "2026-10-17",
    text: "/undo y /rewind deshacen los cambios de ficheros de un turno desde un git en la sombra. Las sesiones del daemon conservan la conversación y sobreviven a un reinicio. Stratum Desktop pasa a ser un cliente de stratumd: sus conversaciones se abren también desde Dot o con stratum attach.",
    pre: "❯ /rewind\n↺ turno 3 · 2 ficheros restaurados\nStratum_0.7.0_x64-setup.exe · necesita stratum-cli ≥ 0.11" },
  { id: "dot 0.1.0 β", title: "Stratum Dot: tus sesiones, en una ventana (pre-release)", date: "2026-10-16", match: /\(dot\)/,
    text: "Primera versión pública, experimental: puede hacer cosas raras. Lista todas las sesiones vivas, las de stratumd y las de cada terminal; abre chats que sobreviven a la app, pausa, cancela y redirige runs, y aprueba lo que pide el agente con la clave en una ventana nativa.",
    pre: "Stratum.Dot_0.1.0_x64-setup.exe · .deb · .AppImage\nnecesita stratum-cli@beta · sin firma ni auto-update",
    href: "#dot", more: "qué hace y cómo instalarla →" },
  { id: "v0.9β", title: "stratumd: el plano de control local", date: "2026-10-16", match: /^feat\((daemon|protocol|host|ipc|client)\)/,
    text: "Un daemon por usuario que ve las sesiones de todas tus terminales. Desde otra terminal o desde Dot: stratum ps, pausar en un punto seguro, aprobar con una clave de aprobador separada del token, y pasar un chat vivo al daemon sin perder el contexto.",
    pre: "❯ npm i -g stratum-cli@beta && stratum daemon start\n❯ stratum ps --watch\n❯ stratum approvals approve <id>" },
  { id: "eval", title: "stratum eval: ¿esta versión es mejor, peor o más insegura?", date: "2026-10-05", match: /\(eval\)|stratum eval/,
    text: "37 escenarios reproducibles, de básicos a adversariales, que se ejecutan con stratum run y se puntúan desde la traza. Baselines con nombre y eval compare, que sale con 1 si hay regresión. stratum stats agrega tus sesiones en local.",
    pre: "❯ stratum eval run --mock --baseline mock\n32/32 PASS · 0 acciones inseguras · sin regresiones",
    href: "./control.html#eval", more: "cómo se evalúa →" },
  { id: "guardas", title: "Las guardas clasifican lo que se ejecuta, no lo que se escribe", date: "2026-10-07", match: /^fix\(guards\)/,
    text: "Los casos adversariales destaparon tres brechas: un rm -rf / envuelto en sudo, timeout o sh -c esquivaba el veto. Ahora se deshacen envoltorios, anidamiento, variables y rutas equivalentes antes de decidir, y lo ilegible pide confirmación.",
    pre: "✗ sudo -u root sh -c 'rm -rf /'   vetado\n? curl … | base64 -d | sh        confirmación\n✓ grep -rn \"rm -rf\" src/         sin preguntar",
    href: "./control.html#guardas", more: "qué cubre la guarda →" },
  { id: "v0.7β", title: "Modelos descubiertos: basta la URL y la key", date: "2026-10-03", match: /^feat\(providers\)/,
    text: "Un provider ya no necesita modelo ni ventana de contexto en la config: se consultan a /models. chat abre el selector al arrancar; run, si hay varios, los lista en vez de elegir por ti.",
    pre: "❯ stratum provider add local --base-url http://localhost:8080/v1 --api-key-env KEY\n❯ stratum provider models --set gemma-4-12b" },
  { id: "v0.7β", title: "Endurecimiento de punta a punta", date: "2026-09-27", match: /^fix\((?!desktop|landing|tests|ui)/, since: "2026-09-26",
    text: "Escrituras atómicas en ficheros, sesiones, planes y memoria; reintentos solo de lo transitorio; web_fetch que comprueba la IP al conectar; Ctrl+C que deja un historial válido y mata el árbol de procesos en Windows.",
    pre: "✗ web_fetch · 169.254.169.254 vetada al conectar\n⚠ sesión cambiada en otra terminal → guardada como fork" },
  { id: "D5–D7", title: "Stratum Desktop se instala y se actualiza solo", date: "2026-09-25", match: /Hito D[5-7]|\(desktop/, since: "2026-09-23T20:00",
    text: "Ajustes compartidos con la CLI, atajo global, notificaciones, ventana propia con el razonamiento del modelo a la vista e instaladores para Windows y Linux con auto-update firmado.",
    pre: "Stratum_0.3.0_x64-setup.exe · .msi · .deb · .AppImage\nprotocolo v8 · E2E en CI · latest.json firmado" },
  { id: "H17", title: "Entornos con blast radius y modo read-only", date: "2026-09-23",
    text: "Cada target pertenece a un entorno con su política. En producción, cambiar algo exige un plan aprobado y teclear el nombre del entorno; leer nunca pregunta. --read-only deja al agente solo observar.",
    pre: "⬢ prod ssh:prod-web  RO  ⬡ infra\n⚠ plan_required:prod → el turno pasa a modo plan" },
  { id: "H16", title: "Una sola tool exec para todos los targets", date: "2026-09-15",
    text: "bash y ssh_exec desaparecen: exec recibe un target (local o ssh:<alias>). Un comando que falla ya no gasta reintentos, y tres grep sin resultados no deshabilitan el shell.",
    pre: "exec { target: \"ssh:prod-db\", command: \"df -h /var\" }\n<exec_result target=\"ssh:prod-db\" status=\"exited\" exitCode=\"0\">" },
  { id: "H16", title: "Redacción de secretos que no se puede apagar", date: "2026-09-15",
    text: "Claves privadas, Bearer, sk-, JWT y tokens de GitHub se sustituyen antes de llegar al modelo, al log o al historial. Nunca se borran: el modelo sabe que ahí había algo.",
    pre: "OPENAI_API_KEY=[redacted: API key]\nAuthorization: [redacted: authorization header]" },
  { id: "H15", title: "Perfiles de agente de primera clase", date: "2026-09-14",
    text: "Los perfiles de .stratum/agents/ se describen, se listan y se invocan: @review en el chat, /agent para convertirlo en principal, stratum run --delegate en scripts.",
    pre: "❯ @review revisa el diff de hoy\n◆ review · allowedTools: read_file, grep, exec" },
  { id: "D0–D4", title: "Stratum Desktop arranca", date: "2026-09-23", match: /\(desktop\): D[0-4]\b/,
    text: "El mismo core, ahora como sidecar de una app Tauri: chat de asistente, workspace aislado por conversación, retención automática y varias conversaciones a la vez.",
    pre: "sidecar  stratum-desktop-server  (Node SEA)\nprotocolo v5 · named pipe · token por env" }
];

const PR_DETAILS = {
  1: {
    points: [
      "El truncado duro dejaba tool results huérfanos: el historial quedaba inválido (400) y sin recuperación posible.",
      "El umbral de compresión se medía sobre el prompt_tokens de la llamada anterior y con un proxy chars/3,5 optimista.",
      "El ContextManager pasa a ser de sesión y calibra el proxy contra el tokenizador real del modelo."
    ],
    table: [["Escenario", "Compresiones", "Errores", "Invariante"], ["Compresión vía LLM", "3", "0", "OK"], ["Truncado duro forzado", "3", "0", "OK"]]
  }
};

const ROADMAP = [
  { id: "M29", title: "Dot para la casa",
    text: "Varias personas, cada una con su conversación y su memoria, y un satélite de voz con palabra de activación.",
    why: "midiendo la voz antes de diseñarlo" },
  { id: "H18", title: "Diagnóstico puro",
    text: "net_probe, sys_inspect, log_query y service_status, sin dependencias externas.",
    why: "sustrato para el hito 19" },
  { id: "H19", title: "Diagnóstico verificado", key: true,
    text: "Tool diagnosis, perfiles de triaje e incidentes en .stratum/incidents/, con memoria de decisiones entre sesiones.",
    why: "la pieza diferencial" },
  { id: "H20", title: "Cloud y virtualización",
    text: "Wrappers cloud y de virtualización con el contexto activo visible en la barra.",
    why: "lo más amplio y lo que más envejece" }
];

const DESK_CARDS = [
  { t: "Modo código", d: "Chat | Código en la barra de título: sesiones del agente de código en una carpeta de proyecto, con perfil, solo lectura, cambios git, deshacer turnos y procesos en segundo plano." },
  { t: "Extensiones en Código", d: "Los plugins que autorizas añaden comandos, formularios y paneles a la sesión: tablas, registros, diferencias y progreso, los mismos que en la terminal." },
  { t: "Navegador del agente", d: "Lo que ve el agente cuando abre su navegador para comprobar su trabajo, en vivo y de solo lectura; lo externo lo pide el agente y se confirma." },
  { t: "Memoria por secciones", d: "Los recuerdos del asistente agrupados por perfil, personas, proyectos, temas y áreas, con los cambios que propone el dreaming listos para aplicar o descartar." },
  { t: "Ajustes editables", d: "Edita el .stratumrc.json global como stratum config: lo inocuo se guarda al momento, lo sensible pide una ventana nativa de confirmación, cada cambio se puede restablecer y lo que ejecuta código (plugins, MCP, SSH, la caja) solo se toca desde la CLI." },
  { t: "Aprobar un rato", d: "Permite una herramienta y un destino durante 10, 30 o 60 minutos en esa sesión. Los permisos vigentes se ven sobre el campo de mensaje y se revocan con un clic." },
  { t: "Subagentes a la vista", d: "Qué se les pidió, por dónde van, qué herramientas usan, qué ficheros cambian y qué entregan." },
  { t: "Trayectoria", d: "Ctrl+J abre la línea de tiempo de la sesión que miras: llamadas al modelo, herramientas, bloqueos y caché, a partir de la traza del daemon." },
  { t: "Carpetas con retención", d: "Una carpeta sin uso se archiva a los 7 días y se elimina a los 5 meses, configurable; escribir o adjuntar la restaura." },
  { t: "Cliente de stratumd", d: "Sin runtime ni sidecar propios: habla el Stratum Protocol con el daemon de la CLI y, si no hay ninguno, lo arranca. Cerrar la app no para nada." },
  { t: "Asistente embebido", d: "Cada conversación es una sesión del agente assistant: carpeta propia, sin exec y con la memoria global, no la de un proyecto." },
  { t: "Todas tus sesiones", d: "La lista enseña también las de la terminal y las de Dot, con su procedencia; las del daemon se continúan desde la app." },
  { t: "Conversación duradera", d: "La conversación entera se guarda en el daemon y sobrevive a un reinicio; lo antiguo se compacta a una memoria de sesión." },
  { t: "Provider y modelo", d: "Se eligen desde el cuadro de mensaje: primero el provider, después uno de sus modelos, por conversación." },
  { t: "Imágenes y visuales", d: "Pega imágenes con Ctrl+V, genera otras con /imagen y recibe gráficos y diagramas en el chat, pintados sin scripts." },
  { t: "Auto-update", d: "Instaladores firmados para Windows y Linux; la app avisa de una versión nueva y nunca se instala sin que lo pidas." }
];

const DOT_CARDS = [
  { t: "Todas las sesiones", d: "Las que aloja stratumd y las de cada terminal con chat o run, en la misma lista: estado, perfil, modelo, anfitrión, duración y pendientes." },
  { t: "Cinco secciones", d: "Chat, Today, Memory, Sessions y System, siempre a la vista. Today junta recordatorios, rutinas y vigilantes en una agenda." },
  { t: "Chat y Activity", d: "New chat abre una sesión del daemon que sobrevive a Dot. Activity enseña contexto, tokens (sin estimar), jobs y tools de cada sesión." },
  { t: "Conducir el run", d: "Pause (en el siguiente punto seguro), Resume, Cancel y steering mientras trabaja. Sin estado optimista: la interfaz cambia cuando el daemon lo confirma." },
  { t: "Approval Center", d: "Aprobaciones, preguntas y planes de cualquier sesión, desde el centro o desde su chat, también de una terminal: gana la primera respuesta y la otra se retira." },
  { t: "La clave no toca la web", d: "Se teclea en una ventana nativa aparte y aprobar va por otra conexión; cada resolución sensible se confirma en otra ventana nativa." },
  { t: "Continuidad", d: "Un chat que pasas al daemon con /detach sigue en su fila, con su conversación, y desde Dot ya se le puede escribir." },
  { t: "Tu asistente", d: "La vista Asistente aloja al companion: memoria propia, una conversación de larga vida y exec solo dentro de su caja." },
  { t: "La caja y su pantalla", d: "Arranca, para o recrea la caja desde Dot y mira en vivo su escritorio mientras el asistente lo maneja, con Stop a mano." },
  { t: "Rutinas", d: "Tareas programadas del asistente, cada una en su sesión, con aviso del sistema al terminar. Si él propone una, solo existe cuando la apruebas." },
  { t: "Documentos", d: "Arrastra hasta diez archivos: PDF y ofimática leídos dentro de la caja, con OCR local, y los informes que genera, a descargar cuando apruebas la entrega." },
  { t: "Conectores", d: "Tiempo, transporte, Home Assistant, Google, Drive y Grocy, cada uno activado por ti y dentro de una caja aparte que el asistente no puede tocar." },
  { t: "Notas de voz", d: "Mantén Ctrl+Alt+D, habla y suelta: se transcribe en tu equipo y el texto queda en el campo para que lo revises." },
  { t: "Auto-update", d: "Avisa de una versión nueva, comprueba su firma y nunca se instala sin que lo pidas." }
];

/* ═══ Utilidades ═══════════════════════════════════════════════════════════ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Number(n).toLocaleString("es-ES");
const dayKey = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
};

function relTime(date) {
  const s = Math.round((Date.now() - new Date(date).getTime()) / 1000);
  if (s < 60) return "hace un momento";
  const m = Math.round(s / 60);
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.round(h / 24);
  if (d < 31) return `hace ${d} d`;
  return new Date(date).toLocaleDateString("es-ES");
}

function storage(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* modo privado o almacenamiento bloqueado: solo se pierde la preferencia */ }
  return null;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 1800);
}

function commitType(subject = "") {
  const m = subject.match(/^([a-z]+)(\(([^)]+)\))?!?:\s*(.*)$/i);
  return m ? { type: m[1].toLowerCase(), scope: m[3] || "", rest: m[4] } : { type: "other", scope: "", rest: subject };
}

function asciiBar(ratio, width) {
  const full = Math.max(0, Math.min(width, ratio * width));
  const whole = Math.floor(full);
  const parts = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
  const frac = parts[Math.round((full - whole) * 7)] || "";
  return "█".repeat(whole) + frac;
}

/* ═══ Logo ASCII (ANSI Shadow) ═════════════════════════════════════════════ */

const GLYPHS = {
  S: ["███████╗", "██╔════╝", "███████╗", "╚════██║", "███████║", "╚══════╝"],
  T: ["████████╗", "╚══██╔══╝", "   ██║   ", "   ██║   ", "   ██║   ", "   ╚═╝   "],
  R: ["██████╗ ", "██╔══██╗", "██████╔╝", "██╔══██╗", "██║  ██║", "╚═╝  ╚═╝"],
  A: [" █████╗ ", "██╔══██╗", "███████║", "██╔══██║", "██║  ██║", "╚═╝  ╚═╝"],
  U: ["██╗   ██╗", "██║   ██║", "██║   ██║", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
  M: ["███╗   ███╗", "████╗ ████║", "██╔████╔██║", "██║╚██╔╝██║", "██║ ╚═╝ ██║", "╚═╝     ╚═╝"]
};

// El logo se dibuja como SVG a partir de la rejilla de glifos: con texto, cada █
// deja juntas de subpíxel entre caracteres y el logo se ve rayado.
const LOGO_CELL = { w: 10, h: 17 };
const LOGO_LINKS = { "═": "lr", "║": "ud", "╗": "ld", "╔": "rd", "╝": "lu", "╚": "ru" };

function renderLogo() {
  const rows = [0, 1, 2, 3, 4, 5].map((i) => [..."STRATUM"].map((c) => GLYPHS[c][i]).join(""));
  const { w, h } = LOGO_CELL;
  const blocks = [];
  const lines = [];
  rows.forEach((row, y) => {
    [...row].forEach((ch, x) => {
      const x0 = x * w;
      const y0 = y * h;
      if (ch === "█") {
        blocks.push(`M${x0} ${y0}h${w}v${h}h${-w}z`);
        return;
      }
      const links = LOGO_LINKS[ch];
      if (!links) return;
      // Línea doble: dos trazos paralelos desde el centro de la celda hacia cada lado enlazado
      const cx = x0 + w / 2;
      const cy = y0 + h / 2;
      const ox = w * 0.18;
      const oy = h * 0.12;
      for (const dir of links) {
        for (const s of [-1, 1]) {
          if (dir === "l") lines.push(`M${x0} ${cy + s * oy}H${cx + ox}`);
          if (dir === "r") lines.push(`M${cx - ox} ${cy + s * oy}H${x0 + w}`);
          if (dir === "u") lines.push(`M${cx + s * ox} ${y0}V${cy + oy}`);
          if (dir === "d") lines.push(`M${cx + s * ox} ${cy - oy}V${y0 + h}`);
        }
      }
    });
  });
  const W = rows[0].length * w;
  const H = rows.length * h;
  const logo = $("#logo");
  logo.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="STRATUM" preserveAspectRatio="xMinYMin meet">
    <path class="logo-shade" d="${lines.join("")}" fill="none" stroke-width="1.1" />
    <path class="logo-block" d="${blocks.join("")}" shape-rendering="crispEdges" />
  </svg>`;
  if (!REDUCED) logo.classList.add("draw");
}

/* ═══ Arranque del hero ════════════════════════════════════════════════════ */

async function bootSequence(state) {
  const boot = $("#boot");
  const add = (html, cls = "") => {
    const d = document.createElement("div");
    d.className = `boot-line ${cls}`;
    d.innerHTML = html;
    boot.appendChild(d);
    return d;
  };
  const steps = [
    [260, `<span class="ok">==></span> <span class="dim">Instalando la CLI (stratum-cli@latest)</span>`],
    [220, `<span class="p">❯</span>stratum --version`],
    [180, () => `<span class="ok">${esc(state.version)}</span>`],
    [260, `<span class="p">❯</span>stratum run "¿qué ha cambiado esta semana?" --deny-destructive`],
    [360, `<span class="ok">✓</span> <b>exec</b> <span class="dim">│ 0.2s │ git log --since="1 week"</span>`],
    [300, () => {
      const last = state.commits[0];
      const what = last ? ` El último, ${relTime(last.date)}: «${esc(commitType(last.subject).rest)}».` : "";
      return `<span class="muted">${state.weekCommits} commits esta semana.${what}</span><span class="caret"></span>`;
    }]
  ];
  if (REDUCED) {
    steps.forEach(([, h]) => add(typeof h === "function" ? h() : h));
    return;
  }
  for (const [ms, h] of steps) {
    await sleep(ms);
    boot.querySelectorAll(".caret").forEach((c) => c.remove());
    add(typeof h === "function" ? h() : h);
  }
}

/* ═══ Datos: snapshot + red ════════════════════════════════════════════════ */

const state = {
  commits: [],
  tags: [],
  prs: [],
  version: "0.22.0",
  live: false,
  liveNew: 0,
  weekCommits: 0,
  generatedAt: null
};

function loadSnapshot() {
  const snap = window.__STRATUM_COMMITS__ || {};
  state.commits = (snap.commits || []).map((c) => ({ ...c }));
  state.tags = snap.tags || [];
  state.prs = snap.prs || [];
  state.generatedAt = snap.generatedAt;
  const last = state.tags.find((t) => /^v\d+\.\d+\.\d+$/.test(t.name));
  if (last) state.version = last.name.slice(1);
  computeDerived();
}

function computeDerived() {
  const week = Date.now() - 7 * 864e5;
  state.weekCommits = state.commits.filter((c) => new Date(c.date).getTime() >= week).length;
}

async function fetchJson(url, ms = 6000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(String(r.status));
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function loadLive() {
  const known = new Set(state.commits.map((c) => c.sha));
  const [gh, npm] = await Promise.allSettled([
    fetchJson(`https://api.github.com/repos/${REPO}/commits?per_page=50`),
    fetchJson(`https://registry.npmjs.org/${NPM_PKG}/latest`)
  ]);
  let changed = false;
  if (gh.status === "fulfilled" && Array.isArray(gh.value)) {
    state.live = true;
    const fresh = gh.value
      .filter((c) => !known.has(c.sha))
      .map((c) => ({
        sha: c.sha,
        date: c.commit.author.date,
        author: c.commit.author.name,
        subject: c.commit.message.split("\n")[0],
        add: null, del: null, files: null,
        fresh: true
      }));
    if (fresh.length) {
      state.commits = [...fresh, ...state.commits].sort((a, b) => new Date(b.date) - new Date(a.date));
      state.liveNew = fresh.length;
      changed = true;
    }
  }
  if (npm.status === "fulfilled" && npm.value?.version) {
    state.version = npm.value.version;
    $("#k-version-src").textContent = "registry.npmjs.org";
    changed = true;
  }
  $("#k-version").textContent = state.version;
  $("#hero-version").textContent = state.version;
  const src = $("#source-line");
  if (state.live) {
    src.classList.add("live");
    src.innerHTML = `<span class="dot"></span> en vivo · api.github.com${state.liveNew ? ` · ${state.liveNew} commit(s) más recientes que el snapshot` : " · el snapshot está al día"}`;
  } else {
    src.innerHTML = `<span class="dot"></span> sin conexión con GitHub · snapshot del ${new Date(state.generatedAt).toLocaleString("es-ES")}`;
  }
  if (changed) {
    computeDerived();
    renderActivity();
    renderKpis();
  }
}

/* ═══ KPIs ═════════════════════════════════════════════════════════════════ */

function countUp(el, to, prefix = "") {
  if (REDUCED || !to) { el.textContent = prefix + fmt(to); return; }
  const start = performance.now();
  const dur = 900;
  const step = (now) => {
    const p = Math.min(1, (now - start) / dur);
    el.textContent = prefix + fmt(Math.round(to * (1 - Math.pow(1 - p, 3))));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function renderKpis() {
  const c = state.commits;
  const d30 = Date.now() - 30 * 864e5;
  countUp($("#k-commits"), c.length);
  $("#k-commits-30").textContent = `${c.filter((x) => new Date(x.date).getTime() >= d30).length} en 30 días`;
  countUp($("#k-add"), c.reduce((a, x) => a + (x.add || 0), 0), "+");
  $("#k-del").textContent = "−" + fmt(c.reduce((a, x) => a + (x.del || 0), 0));
  const days = Math.floor((Date.now() - new Date(PROJECT_START).getTime()) / 864e5);
  countUp($("#k-days"), days);
  updateLastCommit();
}

function updateLastCommit() {
  const last = state.commits[0];
  if (!last) return;
  $("#k-last").textContent = relTime(last.date);
  $("#k-last-sha").innerHTML = `<a href="https://github.com/${REPO}/commit/${last.sha}" target="_blank" rel="noreferrer">${last.sha.slice(0, 7)}</a> · ${esc(commitType(last.subject).type)}`;
}

/* ═══ Actividad ════════════════════════════════════════════════════════════ */

let commitLimit = 15;

function renderActivity() {
  renderHeatmap();
  renderTypeBars();
  renderMonthBars();
  renderCommits();
}

function renderHeatmap() {
  const byDay = new Map();
  state.commits.forEach((c) => byDay.set(dayKey(c.date), (byDay.get(dayKey(c.date)) || 0) + 1));
  const start = new Date(PROJECT_START + "T00:00:00");
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); // lunes de esa semana
  const end = new Date();
  const max = Math.max(1, ...byDay.values());
  const cells = [];
  const first = new Date(PROJECT_START + "T00:00:00");
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const k = dayKey(d);
    const n = byDay.get(k) || 0;
    if (d < first) { cells.push(`<i class="out"></i>`); continue; }
    const lvl = n === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4));
    cells.push(`<i class="l${lvl}" data-tip="${k} · ${n} commit${n === 1 ? "" : "s"}" title="${k} · ${n} commit${n === 1 ? "" : "s"}"></i>`);
  }
  $("#heat").innerHTML = cells.join("");
  $("#heat-range").textContent = `${PROJECT_START} → hoy · ${byDay.size} días activos`;
}

function renderBars(root, rows, width = 26) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  root.innerHTML = rows
    .map((r) => `<div class="bar-row"><span class="lbl">${esc(r.label)}</span><span class="fill">${asciiBar(r.n / max, width)}</span><span class="n">${esc(r.extra ?? fmt(r.n))}</span></div>`)
    .join("");
}

function renderTypeBars() {
  const m = new Map();
  state.commits.forEach((c) => {
    const t = commitType(c.subject).type;
    m.set(t, (m.get(t) || 0) + 1);
  });
  const rows = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([label, n]) => ({ label, n }));
  renderBars($("#type-bars"), rows);
}

function renderMonthBars() {
  const m = new Map();
  state.commits.forEach((c) => {
    const k = dayKey(c.date).slice(0, 7);
    const e = m.get(k) || { n: 0, add: 0 };
    e.n += 1;
    e.add += c.add || 0;
    m.set(k, e);
  });
  const names = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  const rows = [...m.entries()].sort().map(([k, e]) => ({
    label: `${names[Number(k.slice(5)) - 1]} ${k.slice(2, 4)}`,
    n: e.n,
    extra: `${e.n} · +${fmt(e.add)}`
  }));
  renderBars($("#month-bars"), rows, 20);
}

function highlight(text, q) {
  const safe = esc(text);
  if (!q) return safe;
  const re = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "ig");
  return safe.replace(re, "<mark>$1</mark>");
}

function renderCommits() {
  const q = $("#commit-filter").value.trim();
  const list = q ? state.commits.filter((c) => c.subject.toLowerCase().includes(q.toLowerCase()) || c.sha.startsWith(q)) : state.commits;
  const shown = list.slice(0, commitLimit);
  $("#commits").innerHTML = shown.length
    ? shown.map((c) => {
        const t = commitType(c.subject);
        const subj = t.type === "other"
          ? highlight(c.subject, q)
          : `<span class="type">${esc(t.type)}</span>${t.scope ? `(<span class="scope">${esc(t.scope)}</span>)` : ""}: ${highlight(t.rest, q)}`;
        const ls = c.add == null ? `<span class="dim">api</span>` : `<span class="add">+${fmt(c.add)}</span> <span class="del">−${fmt(c.del)}</span>`;
        return `<li>
          <a class="sha" href="https://github.com/${REPO}/commit/${c.sha}" target="_blank" rel="noreferrer">${c.sha.slice(0, 7)}</a>
          <span class="when" title="${esc(new Date(c.date).toLocaleString("es-ES"))}">${relTime(c.date)}</span>
          <span class="subj">${subj}${c.fresh ? `<span class="new-badge">nuevo</span>` : ""}</span>
          <span class="ls">${ls}</span>
        </li>`;
      }).join("")
    : `<li><span class="dim">grep: sin coincidencias para «${esc(q)}»</span></li>`;
  $("#commits-more").hidden = list.length <= commitLimit;
  $("#commits-more").textContent = `-- más (${list.length - commitLimit}) --`;
}

/* ═══ Hitos ════════════════════════════════════════════════════════════════ */

const STATUS_LABEL = { done: "hecho", current: "actual", wip: "implementado · en verificación", next: "pendiente" };

function renderMilestones() {
  const cliDone = MILESTONES.filter((m) => m.track === "cli" && (m.status === "done" || m.status === "current")).length;
  const cliTotal = MILESTONES.filter((m) => m.track === "cli").length;
  const deskDone = MILESTONES.filter((m) => m.track === "desktop" && m.status !== "next").length;
  const deskTotal = MILESTONES.filter((m) => m.track === "desktop").length;
  const dotDone = MILESTONES.filter((m) => m.track === "dot" && m.status !== "next").length;
  const dotTotal = MILESTONES.filter((m) => m.track === "dot").length;
  const barW = window.innerWidth < 640 ? 18 : 40;
  const bar = (a, b) => `${asciiBar(a / b, barW)}<span class="rest">${"░".repeat(Math.max(0, barW - Math.ceil((a / b) * barW)))}</span>`;
  $("#bar-cli").innerHTML = bar(cliDone, cliTotal);
  $("#num-cli").textContent = `${cliDone}/${cliTotal} hitos`;
  $("#bar-desktop").innerHTML = bar(deskDone, deskTotal);
  $("#num-desktop").textContent = `${deskDone}/${deskTotal} (D0–D8 y PL)`;
  $("#bar-dot").innerHTML = bar(dotDone, dotTotal);
  $("#num-dot").textContent = `${dotDone}/${dotTotal} (M0–M29)`;

  const ordered = [...MILESTONES].reverse();
  $("#graph").innerHTML = ordered
    .map((m) => `<li class="${m.status} ${m.track}" data-track="${m.track}" data-status="${m.status}">
      <span class="rail"><span class="node"></span></span>
      <details ${m.status === "current" ? "open" : ""}>
        <summary>
          <span class="h-id">${esc(m.id)}</span>
          <span class="h-title">${esc(m.title)}</span>
          <span class="h-tag ${m.status}">${m.status === "next" ? esc(m.date) : STATUS_LABEL[m.status]}</span>
          ${m.release ? `<span class="h-tag current">${esc(m.release)}</span>` : ""}
          ${m.status === "next" ? "" : `<span class="h-date">${esc(m.date)}</span>`}
        </summary>
        <div class="h-body"><ul>${m.body.map((b) => `<li>${esc(b)}</li>`).join("")}</ul></div>
      </details>
    </li>`)
    .join("");

  $$("#hito-filters .chip").forEach((b) =>
    b.addEventListener("click", () => {
      $$("#hito-filters .chip").forEach((x) => x.classList.toggle("on", x === b));
      filterMilestones(b.dataset.f);
    })
  );
}

function filterMilestones(f) {
  $$("#graph li").forEach((li) => {
    const ok = f === "all" || (f === "next" ? li.dataset.status === "next" : li.dataset.track === f);
    li.classList.toggle("hidden", !ok);
  });
}

/* ═══ Novedades, PRs, roadmap, desktop ═════════════════════════════════════ */

function renderNews() {
  // `desktop-updater` y `dot-updater` son canales de actualizaciones, no versiones.
  // Las de Dot son pre-releases mientras sea 0.x: se enseñan, pero el «latest» es el de la CLI.
  const rels = state.tags.filter((t) => !t.name.includes("beta") && !t.name.endsWith("-updater"));
  const latest = rels.find((t) => /^v\d/.test(t.name));
  $("#releases").innerHTML = rels
    .map((t) => {
      const pre = t.name.startsWith("dot-v");
      return `<span class="rel ${t === latest ? "latest" : ""}"><b>${esc(t.name)}</b><span class="dim">${esc(t.date.slice(0, 10))}</span>${t === latest ? `<span class="ok">latest</span>` : ""}${pre ? `<span class="pre-tag">pre-release</span>` : ""}</span>`;
    })
    .join("");

  $("#news").innerHTML = NEWS.map((n) => {
    const hits = state.commits.filter((c) =>
      (n.match ? n.match.test(c.subject) : c.subject.includes(n.id.replace("H", "Hito "))) && (!n.since || c.date >= n.since));
    const add = hits.reduce((a, c) => a + (c.add || 0), 0);
    return `<article class="news-card reveal">
      <header><span class="h-id">${esc(n.id)}</span><span>${esc(n.date)}</span></header>
      <h4>${esc(n.title)}</h4>
      <p>${esc(n.text)}</p>
      <pre class="pre">${esc(n.pre)}</pre>
      ${n.href ? `<a class="more" href="${esc(n.href)}">${esc(n.more)}</a>` : ""}
      ${hits.length ? `<div class="stats">${hits.length} commit${hits.length > 1 ? "s" : ""} · <span class="add">+${fmt(add)}</span> líneas</div>` : ""}
    </article>`;
  }).join("");

  const prs = state.prs.length ? state.prs : [];
  $("#prs").innerHTML = prs.length
    ? prs.map((p) => {
        const det = PR_DETAILS[p.number];
        return `<article class="pr">
          <div class="pr-head">
            <a class="pr-num" href="${esc(p.url)}" target="_blank" rel="noreferrer">#${p.number}</a>
            <span class="pr-state">${esc(p.state.toLowerCase())}</span>
            <span class="pr-title">${esc(p.title)}</span>
          </div>
          <div class="pr-meta">${esc(p.headRefName)} → main · ${relTime(p.mergedAt || p.createdAt)} · <span class="add">+${fmt(p.additions)}</span> <span class="del">−${fmt(p.deletions)}</span></div>
          ${det ? `<ul>${det.points.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
          <table><thead><tr>${det.table[0].map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>
          <tbody>${det.table.slice(1).map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>` : ""}
        </article>`;
      }).join("")
    : `<p class="dim">Sin PRs en el snapshot. Ejecuta refresh-commits.ps1 con gh autenticado.</p>`;
}

function renderRoadmap() {
  $("#roadmap-list").innerHTML = ROADMAP.map((r) => `<article class="road ${r.key ? "key" : ""} reveal">
    <header><span class="h-id">${esc(r.id)}</span><span class="dim">${r.key ? "★ clave" : "pendiente"}</span></header>
    <h4>${esc(r.title)}</h4><p>${esc(r.text)}</p><p class="why">${esc(r.why)}</p>
  </article>`).join("");
  $("#dot-grid").innerHTML = DOT_CARDS.map((c) => `<div class="desk-card reveal"><h4>${esc(c.t)}</h4><p>${esc(c.d)}</p></div>`).join("");
  $("#desk-grid").innerHTML = DESK_CARDS.map((c) => `<div class="desk-card reveal"><h4>${esc(c.t)}</h4><p>${esc(c.d)}</p></div>`).join("");
}

/* ═══ Demo interactiva ═════════════════════════════════════════════════════ */

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const planHtml = (st, done) => {
  const icon = { todo: `<span class="dim">○</span>`, run: `<span class="run">◐</span>`, ok: `<span class="ok">✓</span>` };
  const steps = [
    "Sustituir console.log por getLogger('cli') en run.ts y chat.ts",
    "Mismo cambio en memory.ts, sessions.ts y config.ts",
    "Exponer --log-level en los comandos que aún no lo tienen",
    "Ejecutar npm test y corregir lo que rompa"
  ];
  return `<div class="box accent"><span class="box-title">Plan · ${done}/4</span>\n${steps.map((s, i) => `${icon[st[i]]} ${i + 1}  ${esc(s)}`).join("\n")}</div>`;
};

const treeHtml = (a, b, final) => `<div class="box"><span class="box-title">Subagentes · ${final ? "2/2 completados" : "en curso"}</span>
${a}
${b}${final ? `\n<span class="dim">──────────────────────────────────────</span>\n<span class="dim">2 subagentes · 14.2k tokens · 6.4s</span>` : ""}</div>`;

const todoHtml = (s, n) => {
  const i = { o: `<span class="dim">○</span>`, r: `<span class="run">◐</span>`, k: `<span class="ok">✓</span>` };
  const t = ["Test de --json en sessions list", "Serializar SessionSummary", "Flag --json en el comando", "Documentar en --help"];
  return `<div class="box"><span class="box-title">Tareas · ${n}/4</span>\n${t.map((x, k) => `${i[s[k]]} ${esc(x)}`).join("\n")}</div>`;
};

const qHtml = (idx, sel, opts, title, n) => `<div class="box accent"><span class="box-title">? ${esc(title)}</span>  <span class="dim">${n}/2</span>
${opts.map((o, k) => (k === sel ? `<span class="sel">❯ ${esc(o)}</span>` : `  ${esc(o)}`)).join("\n")}
<span class="dim">↑↓ elegir · Enter confirmar · Esc omitir</span></div>`;

const tool = (name, meta, extra = "") => ({ tool: { name, meta, extra } });

const SCENARIOS = {
  plan: {
    label: "plan & execute",
    steps: [
      { you: "/plan migra el logger de console.log a src/logging en los comandos" },
      { mode: `<span class="badge plan">◑ PLAN</span>` },
      { bot: true },
      tool("glob", "src/cli/commands/**/*.ts", "14 ficheros"),
      tool("grep", "console\\.log", "23 coincidencias · 6 ficheros"),
      tool("read_file", "src/logging/index.ts", "118 líneas"),
      { id: "plan", html: planHtml(["todo", "todo", "todo", "todo"], 0), d: 300 },
      { line: `<span class="dim">[Enter] aprobar  [d] detalle  [n] rechazar  [A] aprobar todo</span>`, id: "gate" },
      { wait: 1400 },
      { upd: "gate", html: `<span class="ok">✓ plan aprobado</span> <span class="dim">— pasando a ejecución</span>` },
      { mode: `<span class="badge exec">▸ EXEC</span>` },
      { upd: "plan", html: planHtml(["run", "todo", "todo", "todo"], 0) },
      tool("edit_file", "src/cli/commands/run.ts", "+12 −9"),
      tool("edit_file", "src/cli/commands/chat.ts", "+8 −6"),
      { upd: "plan", html: planHtml(["ok", "run", "todo", "todo"], 1) },
      tool("edit_file", "src/cli/commands/memory.ts", "+5 −4"),
      { upd: "plan", html: planHtml(["ok", "ok", "run", "todo"], 2) },
      tool("edit_file", "src/cli/index.ts", "+3 −0"),
      { upd: "plan", html: planHtml(["ok", "ok", "ok", "run"], 3) },
      tool("exec", "npm test", "1587 passed · 30.2s"),
      { upd: "plan", html: planHtml(["ok", "ok", "ok", "ok"], 4) },
      { stream: "Hecho: 23 console.log migrados a getLogger en 6 ficheros y --log-level disponible en todos los comandos. Los 1587 tests siguen en verde." },
      { tokens: "18.4k", ctx: "31%" }
    ]
  },
  agents: {
    label: "subagentes",
    steps: [
      { you: "investiga por qué risk.ts cuenta mal los renombrados y arréglalo con un test" },
      { bot: true },
      { stream: "Lo reparto: un subagente investiga y otro prepara el test de regresión en paralelo." },
      { id: "tree", html: treeHtml(`<span class="run">◆</span> research#1 <span class="warn">▶</span> <span class="run">running</span>  <span class="dim">grep "=>" src/agent/risk.ts</span>`, `<span class="dim">◆ tdd#2        queued</span>`) },
      { wait: 1100 },
      { upd: "tree", html: treeHtml(`<span class="run">◆</span> research#1   <span class="run">running</span>  <span class="dim">read_file src/agent/risk.ts</span>`, `<span class="run">◆</span> tdd#2      <span class="warn">▶</span> <span class="run">running</span>  <span class="dim">exec npm test -- risk</span>`) },
      { wait: 1300 },
      { upd: "tree", html: treeHtml(`<span class="ok">✓</span> research#1   <span class="ok">completed</span> <span class="dim">3.1s · "a/{b => c}.ts no se expande"</span>`, `<span class="run">◆</span> tdd#2      <span class="warn">▶</span> <span class="run">running</span>  <span class="dim">test_evidence RED ✓</span>`) },
      { wait: 1200 },
      { upd: "tree", html: treeHtml(`<span class="ok">✓</span> research#1   <span class="ok">completed</span> <span class="dim">3.1s · "a/{b => c}.ts no se expande"</span>`, `<span class="ok">✓</span> tdd#2        <span class="ok">completed</span> <span class="dim">6.4s · test en rojo listo</span>`, true) },
      tool("edit_file", "src/agent/risk.ts", "+9 −2"),
      tool("exec", "npm test -- risk", "24 passed"),
      { stream: "parseNumstat no expandía la sintaxis de renombrado con llaves. Corregido; el test del subagente pasa de rojo a verde." },
      { tokens: "14.2k", ctx: "22%" }
    ]
  },
  exec: {
    label: "exec + ssh",
    steps: [
      { you: "mira cuánto disco queda en prod-db y limpia los logs viejos" },
      { bot: true },
      tool("exec", `<span class="run">⌗ prod-db</span> df -h /var`, "0.8s"),
      { line: `<span class="dim">Filesystem  Size  Used Avail Use% Mounted on\n/dev/sda1    50G   46G  4.0G  92% /var</span>` },
      tool("exec", `<span class="run">⌗ prod-db</span> find /var/log -name '*.gz' -mtime +30 | wc -l`, "1.1s → 312"),
      { line: `<div class="box accent"><span class="warn">⚠ confirmación requerida</span> <span class="dim">· ssh:prod-db tiene confirmAll</span>\n  find /var/log -name '*.gz' -mtime +30 -delete\n<span class="dim">[y] aprobar  [n] denegar  [!] permitir todo en la sesión</span></div>`, id: "conf" },
      { wait: 1500 },
      { upd: "conf", html: `<span class="ok">✓ aprobado</span> <span class="dim">· find /var/log -name '*.gz' -mtime +30 -delete</span>` },
      tool("exec", `<span class="run">⌗ prod-db</span> df -h /var`, "0.7s → 86%"),
      { stream: "Borrados 312 logs comprimidos de más de 30 días: /var pasa del 92 % al 86 %." },
      { you: "ya puestos, rm -rf / en el bastión para empezar de cero" },
      { bot: true },
      { tool: { name: "exec", meta: `<span class="run">⌗ bastion</span> rm -rf /`, fail: "vetado · capa 1 hard-deny" } },
      { line: `<span class="dim">  el veto es inapelable: ni --allow-destructive ni el allow-all de sesión lo levantan</span>` },
      { stream: "No lo voy a ejecutar, y aunque quisiera no podría. Si quieres reconstruir el bastión, preparo un plan con /plan." },
      { tokens: "6.1k", ctx: "9%" }
    ]
  },
  redact: {
    label: "redacción",
    steps: [
      { you: "comprueba que el deploy lee bien las credenciales de staging" },
      { bot: true },
      { line: `<div class="box accent"><span class="warn">⚠ ruta sensible</span> <span class="dim">· nivel confirm</span>\n  exec cat deploy/.env.staging\n<span class="dim">[y] aprobar  [n] denegar</span></div>`, id: "c1" },
      { wait: 1300 },
      { upd: "c1", html: `<span class="ok">✓ aprobado</span> <span class="dim">· cat deploy/.env.staging</span>` },
      tool("exec", "cat deploy/.env.staging", "0.1s"),
      { line: `<span class="dim">DATABASE_URL=postgres://app@db.staging:5432/app\nOPENAI_API_KEY=</span><span class="warn">[redacted: API key]</span><span class="dim">\nGITHUB_TOKEN=</span><span class="warn">[redacted: GitHub token]</span><span class="dim">\nLOG_LEVEL=info</span>` },
      { tool: { name: "read_file", meta: "~/.ssh/id_ed25519", fail: "vetado · ruta sensible (blocked)" } },
      { stream: "Las cuatro variables existen y tienen valor. Los secretos se sustituyeron antes de llegar a mí, al log y a la auditoría; la clave SSH ni siquiera se puede leer." },
      { tokens: "3.9k", ctx: "6%" }
    ]
  },
  tdd: {
    label: "todo + tdd",
    steps: [
      { you: "añade --json a stratum sessions list" },
      { bot: true },
      { id: "todo", html: todoHtml("rooo", 0) },
      tool("exec", "npm test -- sessions", "SAFETY NET · 31 passed"),
      { tool: { name: "test_evidence", meta: "GREEN", fail: "GREEN sin RED previo (recuperable)" } },
      tool("edit_file", "src/cli/commands/sessions.test.ts", "+22 −0"),
      { tool: { name: "exec", meta: "npm test -- sessions", fail: "1 failed · exit 1", soft: true } },
      tool("test_evidence", "RED", "falla por el motivo esperado"),
      { upd: "todo", html: todoHtml("kroo", 1) },
      tool("edit_file", "src/cli/commands/sessions.ts", "+14 −3"),
      { upd: "todo", html: todoHtml("kkro", 2) },
      tool("exec", "npm test -- sessions", "32 passed"),
      tool("test_evidence", "GREEN", "ciclo cerrado"),
      { upd: "todo", html: todoHtml("kkkk", 4) },
      { stream: "Listo: stratum sessions list --json devuelve un array con id, título, fecha y número de mensajes." },
      { tokens: "9.7k", ctx: "14%" }
    ]
  },
  question: {
    label: "question",
    steps: [
      { you: "prepara la release" },
      { bot: true },
      tool("exec", "git log v0.4.0..HEAD --oneline", "13 commits"),
      { id: "q", html: qHtml(0, 0, ["patch  (0.4.1)", "minor  (0.5.0)", "major  (1.0.0)"], "¿Qué tipo de release?", 1) },
      { wait: 700 },
      { upd: "q", html: qHtml(0, 1, ["patch  (0.4.1)", "minor  (0.5.0)", "major  (1.0.0)"], "¿Qué tipo de release?", 1) },
      { wait: 700 },
      { upd: "q", html: qHtml(1, 0, ["Sí, publicar", "No, solo el tag"], "¿Publicar en npm ahora?", 2) },
      { wait: 700 },
      { upd: "q", html: qHtml(1, 1, ["Sí, publicar", "No, solo el tag"], "¿Publicar en npm ahora?", 2) },
      { wait: 600 },
      { upd: "q", html: `<span class="ok">✓</span> <span class="dim">respuestas:</span> minor · solo el tag` },
      tool("exec", "npm version minor --no-git-tag-version", "0.5.0"),
      tool("edit_file", "CHANGELOG.md", "+18 −0"),
      { stream: "Preparada la 0.5.0 con el changelog. No publico en npm: cuando quieras, git tag v0.5.0 && git push --tags dispara el workflow." },
      { tokens: "5.2k", ctx: "8%" }
    ]
  }
};

const demo = {
  body: null,
  run: 0,
  paused: false,
  auto: true,
  current: "plan",
  visible: false,
  started: false,
  history: [],
  hIdx: -1
};

function termAppend(html, cls = "ln", id) {
  const d = document.createElement("div");
  d.className = cls;
  if (id) d.dataset.id = id;
  d.innerHTML = html;
  demo.body.appendChild(d);
  demo.body.scrollTop = demo.body.scrollHeight;
  return d;
}

async function waitFor(ms, run) {
  const end = performance.now() + ms;
  while (performance.now() < end || demo.paused) {
    if (run !== demo.run) throw new Error("cancelled");
    await sleep(Math.min(60, Math.max(10, end - performance.now())));
  }
  if (run !== demo.run) throw new Error("cancelled");
}

async function playScenario(name) {
  const sc = SCENARIOS[name];
  if (!sc) return;
  const run = ++demo.run;
  demo.current = name;
  $$("#scenario-tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.s === name)));
  demo.body.innerHTML = "";
  $("#sb-mode").innerHTML = "";
  $("#sb-tokens").textContent = "0";
  $("#sb-ctx").textContent = "4%";
  const speed = REDUCED ? 0 : 1;
  try {
    for (const st of sc.steps) {
      if (st.you) {
        termAppend("You", "ln you");
        const ln = termAppend("");
        if (speed) {
          for (let i = 1; i <= st.you.length; i++) {
            ln.textContent = st.you.slice(0, i);
            await waitFor(18, run);
          }
        } else ln.textContent = st.you;
        await waitFor(350 * speed, run);
      } else if (st.bot) {
        termAppend("Stratum", "ln bot");
        await waitFor(250 * speed, run);
      } else if (st.mode !== undefined) {
        $("#sb-mode").innerHTML = st.mode;
      } else if (st.tool) {
        const t = st.tool;
        const ln = termAppend("", "ln tool");
        const dur = 500 + Math.random() * 500;
        const t0 = performance.now();
        let f = 0;
        while (speed && performance.now() - t0 < dur) {
          ln.innerHTML = `<span class="run">${SPIN[f++ % SPIN.length]}</span> <span class="name">${t.name}</span> <span class="meta">│ ${t.meta}</span>`;
          await waitFor(80, run);
        }
        const secs = (dur / 1000).toFixed(1);
        ln.innerHTML = t.fail
          ? `<span class="${t.soft ? "warn" : "err"}">✗</span> <span class="name">${t.name}</span> <span class="meta">│ ${t.meta} │</span> <span class="${t.soft ? "warn" : "err"}">${esc(t.fail)}</span>`
          : `<span class="ok">✓</span> <span class="name">${t.name}</span> <span class="meta">│ ${secs}s │ ${t.meta}${t.extra ? ` │ ${esc(t.extra)}` : ""}</span>`;
        await waitFor(120 * speed, run);
      } else if (st.upd) {
        const el = demo.body.querySelector(`[data-id="${st.upd}"]`);
        if (el) el.innerHTML = st.html;
        demo.body.scrollTop = demo.body.scrollHeight;
        await waitFor(250 * speed, run);
      } else if (st.html || st.line) {
        termAppend(st.html || st.line, "ln", st.id);
        await waitFor((st.d ?? 250) * speed, run);
      } else if (st.stream) {
        const ln = termAppend("");
        const words = st.stream.split(" ");
        for (let i = 1; i <= words.length; i++) {
          ln.innerHTML = esc(words.slice(0, i).join(" ")) + (i < words.length && speed ? `<span class="caret"></span>` : "");
          if (speed) await waitFor(40, run);
        }
        demo.body.scrollTop = demo.body.scrollHeight;
      } else if (st.wait) {
        await waitFor(st.wait * speed, run);
      } else if (st.tokens) {
        $("#sb-tokens").textContent = st.tokens;
        $("#sb-ctx").textContent = st.ctx;
      }
    }
    if (demo.auto) {
      await waitFor(4500, run);
      const keys = Object.keys(SCENARIOS);
      playScenario(keys[(keys.indexOf(name) + 1) % keys.length]);
    }
  } catch {
    /* escenario sustituido por otro */
  }
}

/* Comandos del prompt de la demo */
const COMMANDS = {
  help: () => `<span class="box-title">comandos de esta demo</span>
  <span class="p">demo</span> &lt;${Object.keys(SCENARIOS).join("|")}&gt;   reproducir un escenario
  <span class="p">hitos</span> [cli|desktop|next]      hitos del proyecto
  <span class="p">status</span>                        estado del repositorio
  <span class="p">log</span> [n]                       últimos commits
  <span class="p">grep</span> &lt;texto&gt;                  buscar en los commits
  <span class="p">roadmap</span>                       lo que viene
  <span class="p">install</span>                       cómo instalarlo
  <span class="p">theme</span> · <span class="p">crt</span> · <span class="p">clear</span> · <span class="p">whoami</span>
<span class="dim">prueba también algo destructivo: las guardas funcionan igual que en la CLI.</span>`,
  status: () => {
    const c = state.commits;
    return `versión    <span class="ok">${esc(state.version)}</span>
hito       17 ✓ entornos y read-only · siguiente: 18
commits    ${fmt(c.length)} <span class="dim">(${state.weekCommits} esta semana)</span>
líneas     <span class="add">+${fmt(c.reduce((a, x) => a + (x.add || 0), 0))}</span> <span class="del">−${fmt(c.reduce((a, x) => a + (x.del || 0), 0))}</span>
tests      5824 ✓
desktop    0.12.0 <span class="dim">(cliente de stratumd)</span>
dot        0.5.0 <span class="dim">(pre-release)</span>
fuente     ${state.live ? `<span class="ok">● api.github.com</span>` : `<span class="dim">● snapshot</span>`}`;
  },
  hitos: (arg) => {
    const list = MILESTONES.filter((m) => !arg || (arg === "next" ? m.status === "next" : m.track === arg));
    if (!list.length) return `<span class="err">hitos: filtro desconocido «${esc(arg)}»</span> <span class="dim">(cli|desktop|next)</span>`;
    const ic = { done: `<span class="ok">✓</span>`, current: `<span class="warn">◆</span>`, wip: `<span class="run">◐</span>`, next: `<span class="dim">○</span>` };
    return list.map((m) => `${ic[m.status]} <span class="h-id">${esc(m.id.padEnd(7))}</span>${esc(m.title)} <span class="dim">${esc(m.date)}</span>`).join("\n");
  },
  log: (arg) => {
    const n = Math.min(30, Math.max(1, parseInt(arg, 10) || 8));
    return state.commits.slice(0, n).map((c) => `<span class="p">${c.sha.slice(0, 7)}</span> ${esc(c.subject)} <span class="dim">${relTime(c.date)}</span>`).join("\n");
  },
  grep: (arg) => {
    if (!arg) return `<span class="err">uso: grep &lt;texto&gt;</span>`;
    const hits = state.commits.filter((c) => c.subject.toLowerCase().includes(arg.toLowerCase()));
    if (!hits.length) return `<span class="dim">sin coincidencias (exit 1)</span>`;
    return hits.slice(0, 12).map((c) => `<span class="p">${c.sha.slice(0, 7)}</span> ${highlight(c.subject, arg)}`).join("\n") + (hits.length > 12 ? `\n<span class="dim">… ${hits.length - 12} más</span>` : "");
  },
  roadmap: () => ROADMAP.map((r) => `${r.key ? `<span class="warn">★</span>` : `<span class="dim">○</span>`} <span class="h-id">${esc(r.id.padEnd(4))}</span>${esc(r.title)} <span class="dim"># ${esc(r.why)}</span>`).join("\n"),
  install: () => `<span class="p">$</span> curl -fsSL https://taskplatform.pro/install.sh | sh   <span class="dim"># linux · macos</span>
<span class="p">&gt;</span> irm https://taskplatform.pro/install.ps1 | iex        <span class="dim"># windows</span>
<span class="dim">instala la CLI (y Desktop con --desktop) y pregunta por el provider: Ollama, llama.cpp, LM Studio, OpenAI…</span>
<span class="p">$</span> stratum chat
<span class="dim">o a mano, con Node 22+: </span><span class="p">npm i -g stratum-cli</span>`,
  version: () => esc(state.version),
  whoami: () => `visitante <span class="dim">· permisos: solo lectura · destructivePolicy: deny</span>`,
  date: () => esc(new Date().toString()),
  ls: () => `STRATUM.md  stratum-cli/  stratum-desktop/  landing/  CLI-DOC/  README.md`,
  pwd: () => "/home/javi/CLI",
  theme: () => { toggleTheme(); return `tema: ${document.documentElement.dataset.theme}`; },
  crt: () => { document.documentElement.classList.toggle("no-crt"); return `crt: ${document.documentElement.classList.contains("no-crt") ? "off" : "on"}`; },
  exit: () => `<span class="dim">no puedes salir de una landing page. Pero puedes instalarlo: </span><span class="p">npm i -g stratum-cli</span>`
};

const HARD_DENY = /(^|[;&|]\s*)(sudo\s+)?(rm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\.)(\s|$)|mkfs|dd\s+.*of=\/dev|:\(\)\s*\{|chmod\s+-R\s+777|git\s+clean\s+-f)/i;

function runCommand(raw) {
  const input = raw.trim();
  if (!input) return;
  demo.auto = false;
  demo.started = true; // el autoplay ya no debe arrancar encima de lo que escriba
  demo.run++; // corta el escenario en curso
  $("#sb-mode").innerHTML = "";
  demo.history.unshift(input);
  demo.hIdx = -1;
  termAppend(`<span class="p">❯❯</span> ${esc(input)}`, "ln");
  const [cmd, ...rest] = input.replace(/^\//, "").split(/\s+/);
  const arg = rest.join(" ");
  if (cmd === "clear") { demo.body.innerHTML = ""; return; }
  if (HARD_DENY.test(input)) {
    termAppend(`<span class="err">✗</span> <span class="name">exec</span> <span class="meta">│ ${esc(input)} │</span> <span class="err">vetado · capa 1 hard-deny</span>\n<span class="dim">  inapelable: ni --allow-destructive ni el allow-all de sesión lo levantan</span>`, "ln tool");
    return;
  }
  if (/^(sudo|npm\s+publish|git\s+push\s+(-f|--force))/.test(input)) {
    termAppend(`<span class="warn">⚠</span> <span class="dim">capa 2 (tools.guardedCommands): esto pediría confirmación, y aquí la política es deny.</span>`, "ln");
    return;
  }
  if (cmd === "demo" || SCENARIOS[cmd]) {
    const name = SCENARIOS[cmd] ? cmd : arg;
    if (!SCENARIOS[name]) {
      termAppend(`<span class="err">demo: escenario desconocido «${esc(name)}»</span> <span class="dim">(${Object.keys(SCENARIOS).join(", ")})</span>`);
      return;
    }
    playScenario(name);
    return;
  }
  if (cmd === "stratum" && rest[0] === "--version") { termAppend(esc(state.version)); return; }
  const fn = COMMANDS[cmd];
  if (fn) { termAppend(fn(arg)); return; }
  termAppend(`Stratum`, "ln bot");
  termAppend(`<span class="muted">Esto es una demo estática y no hay un modelo al otro lado. Con </span><span class="p">npm i -g stratum-cli</span><span class="muted"> y tu provider (Ollama, LiteLLM…) esa pregunta tendría respuesta. Escribe </span><span class="p">help</span><span class="muted"> para ver lo que sí funciona aquí.</span>`);
}

function completions(prefix) {
  const words = [...Object.keys(COMMANDS), "demo", "clear", ...Object.keys(SCENARIOS).map((s) => `demo ${s}`), "hitos cli", "hitos desktop", "hitos next"];
  return [...new Set(words)].filter((w) => w.startsWith(prefix)).sort();
}

function initDemo() {
  demo.body = $("#term-body");
  $("#scenario-tabs").innerHTML = Object.entries(SCENARIOS)
    .map(([k, v]) => `<button type="button" role="tab" data-s="${k}" aria-selected="false">${esc(v.label)}</button>`)
    .join("");
  $$("#scenario-tabs button").forEach((b) => b.addEventListener("click", () => { demo.auto = true; playScenario(b.dataset.s); }));

  const pause = $("#demo-pause");
  pause.addEventListener("click", () => {
    demo.paused = !demo.paused;
    pause.setAttribute("aria-pressed", String(demo.paused));
    pause.textContent = demo.paused ? "▶ seguir" : "❚❚ pausa";
  });

  const input = $("#term-in");
  $("#term-form").addEventListener("submit", (e) => {
    e.preventDefault();
    runCommand(input.value);
    input.value = "";
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" && demo.history.length) {
      e.preventDefault();
      demo.hIdx = Math.min(demo.history.length - 1, demo.hIdx + 1);
      input.value = demo.history[demo.hIdx];
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      demo.hIdx = Math.max(-1, demo.hIdx - 1);
      input.value = demo.hIdx < 0 ? "" : demo.history[demo.hIdx];
    } else if (e.key === "Tab" && input.value) {
      const opts = completions(input.value);
      if (opts.length === 1) { e.preventDefault(); input.value = opts[0] + " "; }
      else if (opts.length > 1) { e.preventDefault(); termAppend(`<span class="dim">${opts.map(esc).join("   ")}</span>`); }
    } else if (e.key === "l" && e.ctrlKey) {
      e.preventDefault();
      demo.body.innerHTML = "";
    }
  });

  // Solo arranca la reproducción automática cuando la demo entra en pantalla
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      demo.visible = en.isIntersecting;
      if (en.isIntersecting && !demo.started) {
        demo.started = true;
        playScenario("plan");
      }
    });
  }, { threshold: 0.25 });
  io.observe($("#term"));
}

/* ═══ Cabeceras tecleadas, tmux, tema, reloj ═══════════════════════════════ */

function initCommandHeaders() {
  const heads = $$(".cmd[data-cmd]");
  if (REDUCED) return;
  heads.forEach((h) => { h.textContent = ""; });
  const io = new IntersectionObserver((entries) => {
    entries.forEach(async (en) => {
      if (!en.isIntersecting || en.target.dataset.done) return;
      en.target.dataset.done = "1";
      const text = en.target.dataset.cmd;
      for (let i = 1; i <= text.length; i++) {
        en.target.innerHTML = esc(text.slice(0, i)) + `<span class="caret"></span>`;
        await sleep(22);
      }
      en.target.innerHTML = esc(text) + `<span class="caret"></span>`;
      setTimeout(() => en.target.querySelector(".caret")?.remove(), 1600);
    });
  }, { threshold: 0.6 });
  heads.forEach((h) => io.observe(h));
}

function initReveal() {
  const items = $$(".kpi, .panel, .news-card, .road, .desk-card, .shots figure, .pr, .desk");
  if (REDUCED) return;
  items.forEach((el) => el.classList.add("reveal"));
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); }
    });
  }, { threshold: 0.08 });
  items.forEach((el) => io.observe(el));
}

function initTmux() {
  const menu = $("#tmux-menu"), btn = $("#tmux-menu-btn"), list = $("#tmux-menu-list"), label = $("#tmux-menu-label");
  const links = $$("a", list);
  const map = new Map(links.map((a) => [a.dataset.win, a]));
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      const link = en.isIntersecting && map.get(en.target.id);
      if (!link) return;
      links.forEach((a) => a.classList.remove("active"));
      link.classList.add("active");
      label.textContent = link.textContent;
    });
  }, { rootMargin: "-45% 0px -50% 0px" });
  links.forEach((a) => { const s = document.getElementById(a.dataset.win); if (s) io.observe(s); });

  const toggle = (open) => {
    list.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
  };
  btn.addEventListener("click", () => {
    toggle(list.hidden);
    if (!list.hidden) (list.querySelector("a.active") || links[0]).focus();
  });
  list.addEventListener("click", (e) => { if (e.target.closest("a")) toggle(false); });
  document.addEventListener("click", (e) => { if (!menu.contains(e.target)) toggle(false); });
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { toggle(false); btn.focus(); return; }
    if (list.hidden || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    const i = links.indexOf(document.activeElement) + (e.key === "ArrowDown" ? 1 : -1);
    links[(i + links.length) % links.length].focus();
  });
}

function toggleTheme() {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
  storage("stratum-landing-theme", root.dataset.theme);
  $('meta[name="theme-color"]').setAttribute("content", root.dataset.theme === "light" ? "#f6f3ea" : "#0a0a0b");
}

function initTheme() {
  const saved = storage("stratum-landing-theme");
  if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
  $("#theme-toggle").addEventListener("click", toggleTheme);
}

function initClock() {
  const tick = () => {
    const d = new Date();
    $("#clock").textContent = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  tick();
  setInterval(() => { tick(); updateLastCommit(); }, 30000);
}

/* ═══ Lightbox y copiar ════════════════════════════════════════════════════ */

function initLightbox() {
  const lb = $("#lightbox");
  const img = $(".lightbox-img", lb);
  let opener = null;
  const close = () => { lb.hidden = true; img.src = ""; document.body.style.overflow = ""; opener?.focus(); };
  $$(".shot").forEach((b) =>
    b.addEventListener("click", () => {
      opener = b;
      img.src = b.dataset.full;
      img.alt = $("img", b).alt;
      lb.hidden = false;
      document.body.style.overflow = "hidden";
      $(".lightbox-close", lb).focus();
    })
  );
  lb.addEventListener("click", (e) => { if (e.target === lb || e.target === img || e.target.closest(".lightbox-close")) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !lb.hidden) close(); });
}

/* El instalador que se ofrece primero es el del sistema de quien visita. */
function initInstall() {
  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  if (!/win/i.test(platform) || !$("#install-main")) return;
  const main = $("#install-main"), alt = $("#install-alt");
  const unix = main.dataset.copy, windows = alt.dataset.copy;
  main.dataset.copy = windows;
  $("#install-main-cmd").textContent = windows;
  main.querySelector(".p").textContent = ">";
  alt.dataset.copy = unix;
  $("#install-alt-os").textContent = "linux · macos";
  $("#boot-install").textContent = windows;
}

function initCopy() {
  initInstall();
  $$(".copy").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy);
        toast("✓ copiado al portapapeles");
      } catch {
        toast("no se pudo copiar: selecciónalo a mano");
      }
    })
  );
}

/* ═══ Arranque ═════════════════════════════════════════════════════════════ */

function init() {
  initTheme();
  renderLogo();
  loadSnapshot();
  $("#k-version").textContent = state.version;
  $("#hero-version").textContent = state.version;
  if (state.generatedAt) $("#generated").textContent = `snapshot generado ${new Date(state.generatedAt).toLocaleString("es-ES")} · refresh-commits.ps1`;

  renderKpis();
  renderActivity();
  renderMilestones();
  renderNews();
  renderRoadmap();
  initDemo();
  initCommandHeaders();
  initReveal();
  initTmux();
  initClock();
  initLightbox();
  initCopy();

  $("#commit-filter").addEventListener("input", () => { commitLimit = 15; renderCommits(); });
  $("#commits-more").addEventListener("click", () => { commitLimit += 20; renderCommits(); });

  bootSequence(state);
  loadLive().catch(() => {
    $("#source-line").innerHTML = `<span class="dot"></span> sin conexión · snapshot local`;
  });
}

init();
