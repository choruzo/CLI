---
date: 2026-12-29
tags: [roadmap, hitos, stratum-cli]
status: en-progreso
---

# Roadmap de Stratum

## Estado a 29 de diciembre de 2026

La CLI incluye el daemon local `stratumd`. Desktop y Dot se conectan a él con el
[mismo protocolo](../docs/protocol.md). Desktop trabaja sobre proyectos y carpetas
locales. El asistente de Dot trabaja en una caja con su propia memoria.

| Entrega | Alcance |
|---|---|
| [CLI 0.22.0](../stratum-cli/CHANGELOG.md) | Arranque más rápido, conectores en Chat y Código y creación de recetas en Grocy |
| [Desktop 0.14.0](../stratum-desktop/CHANGELOG.md) | Preliminar. Razonamiento por modelo, conectores, temas e historiales largos |
| [Dot 0.6.0](../stratum-dot/CHANGELOG.md) | Preliminar. Adjuntos múltiples, descargas aprobadas y rutinas por cambios |

### Próximos trabajos

1. **M26, documentos**. CLI 0.20.0 y Dot 0.6.0 incluyen las cinco fases del [flujo de documentos](../docs/dot.md#documentos-en-el-asistente-m26). Se verificaron la recepción de álbumes, la comparación de versiones y la entrega de informes en Dot y Telegram. Queda validar la autorización y la revocación de [Google Drive](../docs/dot.md#m265--google-drive-e-informes-por-cambios) con una cuenta real y probar las confirmaciones de gestión de versiones en Dot. SharePoint sigue como candidato.
2. **M29, asistente doméstico**. Antes de entrenar de nuevo, medir «Calíope» con el reSpeaker, voces reales con permiso y ruido de casa. Quedan el satélite, el reconocimiento de personas y la separación de sus conversaciones, memoria y conectores.

Otros pendientes sin fecha

- **CLI**. `run --background` y `chat --daemon` alojan el trabajo en `stratumd` desde el inicio. `/desktop` traspasa un chat en reposo a Código. Antes de cambiar el alojamiento por defecto, resolver cómo conservar el entorno de la terminal. Sigue abierto el endurecimiento de la identidad del cliente en el daemon (PRD §22, Q1 y Q2).
- **Evaluaciones**. Repetir las mediciones de M24 en Linux. El corte de lecturas idénticas deja pasar consultas que varían un argumento en cada vuelta. Véase la [guía de evaluación](../stratum-cli/docs/eval.md).
- **Dot**. Ampliar las pruebas de voz de extremo a extremo y estudiar los eventos de Home Assistant por WebSocket. Hoy los vigilantes comprueban periódicamente las condiciones.

### Hitos entregados

| Serie | Alcance |
|---|---|
| CLI 0–9 | Terminal, loop, herramientas, memoria, proveedores, planificación, subagentes y SSH. Detalle histórico más abajo |
| CLI 10–15 | Interfaz, disciplina operativa, skills, riesgo, TDD, cambios, tokens, instrucciones y perfiles |
| CLI 16–17 | Ejecución unificada, auditoría, redacción, entornos, solo lectura y perfiles de sesión |
| CLI 18–19 | [Lecturas locales y SSH, triaje e informes de incidentes](../stratum-cli/docs/diagnosis.md). Implementado en el árbol de trabajo, pendiente de publicación |
| CLI 19.1 | Inventario SSH, GPU, comparación de mediciones, contraste de hipótesis y [post mortem](../stratum-cli/docs/diagnosis.md). Pendiente de publicación |
| CLI 19.2 | [Diagnóstico de varios fallos](../stratum-cli/docs/diagnosis.md#investigar-varios-fallos), triaje por subagentes, cronología, soluciones anteriores y revisión del post mortem. Pendiente de publicación |
| CLI 19.3 | [Diagnóstico distribuido](../stratum-cli/docs/diagnosis.md#investigar-servicios-en-varios-servidores), dependencias, revisión de contradicciones, planes reversibles y laboratorio con causas ocultas. Pendiente de publicación |
| CLI 19.4 | [Verificación de recuperación en Docker](../stratum-cli/docs/diagnosis.md#verificar-la-recuperación-en-docker), decisiones según las evidencias, detección de repeticiones y laboratorio con averías reales. Pendiente de publicación |
| CLI 19.5 | [Seguimiento en local y por SSH](../stratum-cli/docs/diagnosis.md#seguimiento-de-servicios-contenedores-y-pods) de servicios, contenedores Docker y pods, detección de recaídas, post mortem con intervenciones y laboratorio de fallos encadenados. Pendiente de publicación |
| CLI 19.6 | [Seguimiento prolongado y memoria de intervenciones](../stratum-cli/docs/diagnosis.md#seguimiento-prolongado-y-memoria-de-intervenciones). Series reanudables, correlación con incidencias anteriores y contraste de resultados favorables, fallos y recaídas en solo lectura. Pendiente de publicación |
| CLI 19.7 | [Memoria aplicada al razonamiento](../stratum-cli/docs/diagnosis.md#memoria-aplicada-al-razonamiento). Priorización de comprobaciones, comparación de intervenciones favorables y evaluación pareada con y sin archivo de incidentes. Pendiente de publicación |
| CLI 20.1 | Lecturas de Docker, Podman y Kubernetes en el contexto activo. Pendiente de publicación |
| Desktop D0–D7 y modo Código | Aplicación, ficheros, retención, ajustes, integración con el SO y actualizaciones. M12 retiró el sidecar |
| M0–M12 | Protocolo, daemon, sesiones entre clientes, aprobación, pausa, continuidad y memoria de sesión |
| M13–M18 | Caja, asistente, pantalla, rutinas, permisos temporales y Telegram |
| M19–M22 | Memoria estructurada, conectores, recordatorios, vigilantes y calendario |
| M23–M25 | Arranque opcional, diagnóstico y avisos, 24 escenarios de evaluación y notas de voz locales en Telegram y Dot |
| M27–M28 | Consulta y propuestas de automatizaciones en Home Assistant, despensa, recetas y menú con Grocy |

El [PRD de Dot, §23.11](../docs/PRD_STRATUM_DOT.md#2311-hitos) recoge las decisiones, las mediciones y los límites por fase.

## Plan original de la CLI

| Hito | Descripción | Duración est. | Estado |
|------|-------------|---------------|--------|
| [[#Hito 0]] | Scaffolding | ~2 días | ✅ Completado |
| [[#Hito 1]] | Core Agent Loop | ~5 días | ✅ Completado |
| [[#Hito 2]] | Memory Layer 1 | ~3 días | ✅ Completado |
| [[#Hito 2.5]] | Init estilo opencode | ~2 días | ✅ Completado |
| [[#Hito 3]] | Tools Day 1 | ~4 días | ✅ Completado |
| [[#Hito 3.5]] | Provider & Model UX | ~2 días | ✅ Completado |
| [[#Hito 4]] | MCP Client | ~4 días | ✅ Completado |
| [[#Hito 4.1]] | MCP carpeta gestionada + arranque no bloqueante | ~2 días | ✅ Completado |
| [[#Hito 5]] | Memory Layers 2 y 3 | ~6 días | ✅ Completado |
| [[#Hito 6]] | Multi-provider Polishing | ~3 días | ✅ Completado |
| [[#Hito 7]] | Plan & Execute Mode | ~7 días | ✅ Completado |
| [[#Hito 8]] | Multi-agent Foundation | ~10 días | ✅ Completado |
| [[#Hito 9]] | SSH Nativo | ~7 días | ✅ Completado |

---

## Hito 0 — Scaffolding del proyecto ✅

- [x] Inicializar proyecto TypeScript con tsup
- [x] CLI entry point con Commander.js
- [x] Sistema de configuración (`.stratumrc.json` + Zod schema)
- [x] Estructura de directorios base
- [x] Script de desarrollo con hot-reload
- [x] Vitest configurado

**Entregable:** `stratum --version` funciona. Config se carga correctamente.

---

## Hito 1 — Core Agent Loop ✅

- [x] `ProviderRouter` con cliente OpenAI-compatible
- [x] Streaming de responses (SSE parser via `eventsource-parser`)
- [x] `ReactLoop` con retry de red (backoff 1s/2s/4s) y política inject & recover
- [x] `ToolRegistry` con `ToolDispatcher` (paralelo + serializado §12.9)
- [x] Tools básicas: `read_file`, `write_file`, `bash`
- [x] `StreamBuffer` para parsing de tool calls SSE fragmentadas (§12.2)
- [x] System prompt base (identidad Stratum + instrucciones ReAct)
- [x] UI terminal: logo con cortina ANSI aditiva previa a Ink y fallback estático; ConversationView con streaming cursor
- [x] `stratum run` en modo plain-text (stdout/stderr separados)

**Entregable:** `stratum chat` arranca la UI interactiva. El agente puede leer archivos y ejecutar comandos. `stratum run "tarea"` funciona en modo plain-text contra Ollama local. 42 tests pasando.

Ver [[Módulos/agent]], [[Módulos/providers]], [[Módulos/tools]], [[Módulos/cli]].

---

## Hito 2 — Memory Layer 1 ✅

- [x] `STRATUM.md` loader (proyecto + global) — `src/memory/project.ts`
- [x] Inyección en system prompt — `buildSystemPrompt(config, memory?)`
- [x] `MemoryManager` capa 1 — `src/memory/manager.ts`
- [x] Compresión de contexto completa (§12.4): usage real + proxy `~`, LLM call, fallback truncado duro, presión irresolvible
- [x] `stratum memory show` — muestra STRATUM.md activo
- [x] `stratum init` reescrito — scan inteligente + síntesis LLM + merge interactivo (§12.13)
- [x] `/init` en chat — conduce `InitAgent` mostrando progreso en la conversación
- [x] `/memory show` en chat — sin round LLM
- [x] `SessionStore` — persistencia a `~/.stratum/sessions/` (§12.6)
- [x] `stratum chat --resume <id>` — restaura historial completo
- [x] `stratum sessions list/resume/delete/prune` — gestión completa
- [x] StatusBar prefijo `~` cuando el conteo es estimado

**Entregable:** El agente inyecta el contexto del proyecto al arrancar, comprime el historial al 80%, persiste sesiones a disco y las reanuda. 73 tests pasando.

Ver [[Módulos/memory]], [[Módulos/sessions]], [[Módulos/agent]], [[Módulos/cli]].

---

## Hito 2.5 — Init estilo opencode ✅

*(cerrado 2026-06-11)*

- [x] `INITIALIZE_PROMPT` como comando-plantilla (`initialize-prompt.ts`), inyectado como mensaje de usuario del agente general
- [x] Tools `glob`, `list_directory`, `grep`
- [x] `read_file` con líneas numeradas (`N: contenido`, tope 2000, paginación por `offset`)
- [x] Truncado de tool outputs (~30k chars, cabeza 80% + cola 20%, `tools/truncate.ts`)
- [x] System prompt con bloque `<env>` dinámico (cwd, worktree, git, plataforma, fecha, model id)
- [x] Compresión conservadora en init (`compressionMode: 'conservative'`, umbral ≥0.92, rondas protegidas duplicadas)
- [x] Auto-retry de escritura de STRATUM.md

**Entregable:** `stratum init` y `/init` operan como comando-plantilla estilo opencode, sin agente especializado. Ver §12.13.

---

## Hito 3 — Tools completos Day 1 ✅

*(cerrado 2026-06-11)*

- [x] `edit_file` — reemplazo exacto `old_string → new_string` (única ocurrencia o `replace_all`) con unified diff propio (`fs/diff.ts`, LCS sin dependencias)
- [x] `list_directory`, `glob`, `grep`
- [x] `web_search` — metabúsqueda DuckDuckGo (scraping HTML) + Tavily (opcional), merge + dedupe + re-rank RRF, top 10
- [x] `web_fetch` — descarga (límite 5 MB) + conversor HTML→markdown propio
- [x] Safety check en `bash` — `isDestructive?()` con `tools.destructivePatterns` y límites de palabra
- [x] Confirmación interactiva en tools destructivas (chat Ink + `stratum run` readline + deny automático en CI sin TTY)
- [x] Timeout y cancelación de tools con `AbortSignal` combinado (`AbortSignal.any`)
- [x] ToolCall UI (Ink): 4 estados pending/running/completed/error, foco Tab, expansión Space
- [x] Markdown rendering dual-mode (`<MarkdownText>` con `marked` + `cli-highlight`)

**Entregable:** Agente con toolset completo del día 1. Puede realizar tareas de código completas.

---

## Hito 3.5 — Provider & Model UX ✅

*(cerrado 2026-06-11)*

- [x] Wizard `stratum provider add`
- [x] `/model` en chat — cambio de modelo en caliente
- [x] `/config_provider` en chat — selección de provider activo

**Entregable:** Alta y cambio de provider/modelo guiado, sin editar `.stratumrc.json` a mano.

---

## Hito 4 — MCP Client ✅

*(cerrado 2026-06-15)*

- [x] `McpServerClient` (`mcp/client.ts`) — conexión stdio a un server
- [x] Conexión a MCP servers desde `.stratumrc.json`
- [x] Auto-registro de MCP tools como `mcp__<server>__<tool>` (`buildMcpTool`, `bridge.ts`)
- [x] `McpManager` (`manager.ts`) — arranque, heartbeat 30 s, backoff 2→4→8 s
- [x] Comando `stratum mcp list`; `/tools` en chat; indicador de conectividad MCP en StatusBar

**Entregable:** Cualquier MCP server se puede conectar y sus tools son utilizables.

---

## Hito 4.1 — MCP carpeta gestionada + arranque no bloqueante ✅

*(cerrado 2026-06-16)*

- [x] Carpeta gestionada `~/.stratum/mcp/` (campo `package` npm; instala una vez, lanza `node` directo, evita overhead de `npx`; `installer.ts`)
- [x] Comando `stratum mcp install [server]`
- [x] `mcp.startup`: `'lazy'` (default, conexión en background con `startBackground`, no bloquea la UI) / `'eager'`
- [x] `startupTimeout` por server (15 s) aborta servers que cuelgan
- [x] Auto-creación de la carpeta gestionada

**Entregable:** Servers MCP por paquete npm sin coste de `npx` en cada arranque; el chat arranca sin esperar a los servers. Ver §12.8.1.

---

## Hito 5 — Memory Layers 2 y 3 ✅

*(cerrado 2026-06-16)*

- [x] `DecisionStore` (`decisions.ts`) — CRUD JSON atómico, id `dec_YYYYMMDD_<nanoid6>`, `embedding_ref = vec_${id}`
- [x] Tool `store_decision` (serialized) + extracción automática LLM-based en background (`extractor.ts`)
- [x] `EmbeddingService` (`embeddings.ts`) — `@xenova/transformers` ONNX local lazy + endpoint HTTP `/v1/embeddings` opcional (fast-fail + latch), guard de symlinks en Windows
- [x] `VectorStore` (`vectors.ts`) — backend `sqlite-vec` cosine (import dinámico) + fallback brute-force JS persistente (`*.fallback.json`)
- [x] Orquestador `DecisionMemory` (`decision-memory.ts`, singleton por ruta) — dedup semántico al guardar + KNN al recuperar
- [x] Tool `recall_decisions` + evento `memory_retrieved` (vía `takeLastRecall`) con indicador discreto en la UI
- [x] Comandos `stratum memory list/search/forget` (CLI) y `/memory list|search|forget` en chat
- [x] Warm-up ONNX opcional (`memory.embeddingWarmup`); deps opcionales en `optionalDependencies` + `external` en tsup

**Entregable:** El agente recuerda decisiones entre sesiones y las recupera semánticamente. Invariante: `decisions.json` nunca se pierde aunque el índice/embedder fallen. 29 tests nuevos. Ver §5, §9, §12.7 y §12.10.

---

## Hito 6 — Multi-provider Polishing ✅

- [x] Backends Ollama / vLLM / llama.cpp / LiteLLM vía el cliente OpenAI-compatible único
- [x] Detección de capacidades (`detectCapabilities` / `classifyBackendByUrl` en `providers/utils.ts`)
- [x] Fallback automático por orden en `ProviderRouter`, con notificación inline `provider_fallback`
- [x] Health check con polling en background (~30 s) que pinta el `●` del status bar
- [x] `/provider <name>` y `/model` con descubrimiento de modelos en vivo
- [x] `stratum providers` como alias de `stratum provider`

**Entregable:** cambiar de backend o de modelo sin reiniciar ni tocar `.stratumrc.json`. Ver [[Módulos/providers]].

---

## Hito 7 — Plan & Execute Mode ✅

> El diseño original (`Planner` con una llamada estructurada + checkpoints por paso)
> **se descartó**. Igual que con `/init` en el Hito 2.5, la calidad emerge del loop
> completo: el modo plan es el propio ReAct con el toolset restringido a read-only
> más un tool de cierre. Ver §12.15.

- [x] Tres fases en un mismo turno: exploración read-only → gate de aprobación → ejecución
- [x] Tools de control `present_plan` / `update_plan`, interceptadas por el loop (no despachadas)
- [x] Allowlist read-only en fase 1; toda tool mutante devuelve `tool_error` recuperable
- [x] Aprobar-una-vez, sin checkpoints por paso (el control fino sigue siendo la confirmación destructiva)
- [x] Persistencia incremental en `.stratum/plans/` — el plan es la fuente de verdad del progreso
- [x] Reanudación: el paso que quedó `in_progress` se marca ambiguo y el agente lo verifica antes de darlo por hecho
- [x] UI `<PlanView>` / `<PlanApproval>` y flag `--plan` en `stratum run`

**Entregable:** planificar antes de tocar nada, con un plan que sobrevive a un cuelgue duro. Ver [[Módulos/agent]].

---

## Hito 8 — Multi-agent Foundation ✅

> También aquí se descartó el diseño original: no hay clase `Orchestrator` ni clases
> `CodeAgent`/`ShellAgent`/`ResearchAgent`. Los perfiles son **ficheros markdown con
> frontmatter**, y la delegación es una tool de control más. Ver §12.16.

**8A — Delegación mínima**
- [x] Tool `delegate_task` interceptada por el loop; contexto **aislado** (el hijo no hereda el historial)
- [x] `ProviderRouter` propio por hijo: un fallback del hijo no muta al padre
- [x] Perfiles en `~/.stratum/agents/` y `<proyecto>/.stratum/agents/` (proyecto gana)
- [x] Profundidad = 1: `delegate_task` está oculta a los subagentes

**8B — Robustez**
- [x] Presupuestos `maxIterations`/`timeoutMs` duros y `maxTokens` best-effort
- [x] Persistencia en `.stratum/subagents/`; un hijo a medias queda `interrupted`
- [x] Reanudación: el padre **verifica** antes de reintentar — un subagente no es idempotente

**8C — UX y especialización**
- [x] Ejecución paralela acotada por semáforo (`agents.maxConcurrency`) + mutex para TTY y memoria
- [x] Evento `subagent_event` y árbol vivo `<AgentTree>` con tool calls anidados
- [x] Inspector read-only `/subagents`
- [x] Detección best-effort de conflictos de fichero entre subagentes

**Entregable:** tareas complejas repartidas entre subagentes por perfil, con resultados agregados.

---

## Hito 9 — SSH Nativo ✅

- [x] `SSHConnectionPool`: conexiones persistentes por alias, apertura lazy, `inflight` como mutex de establecimiento
- [x] Tool `ssh_exec` con `pty`, `stdin`, `cwd`, límite de salida y timeout que matan el proceso remoto
- [x] Tools `ssh_upload` / `ssh_download` vía SFTP
- [x] Inventario `ssh.hosts` en `.stratumrc.json` + validación Zod temprana (auth, `strict`, cadena de `jumpHost`)
- [x] Autenticación: clave privada (con passphrase), ssh-agent del sistema, password, jump hosts
- [x] Verificación de host key: TOFU / `strict` / `insecure`, con `~/.stratum/known_hosts.json`
- [x] Reconexión con backoff 2s → 4s → 8s para conexiones establecidas que se caen
- [x] `stratum ssh list` (conectividad en vivo) y `stratum ssh trust`
- [x] Limpieza de conexiones en el ciclo de SIGINT (§12.12)
- [x] Log de auditoría JSONL con rotación a 10 MB

**Entregable:** administrar infraestructura remota desde el loop ReAct, sin el binario `ssh` del sistema. Ver [[Módulos/tools]] y [[Diario/Hito-9]].

---

## Hito 16 — Ejecución unificada, auditoría universal y redacción ✅

Primer bloque de [[Orientacion-Infraestructura]] (cerrado 2026-09-15).

- [x] `ExecutionTarget` (`local` / `ssh:<alias>`; `container`/`pod`/`winrm` reservados)
- [x] Tool `exec` sobre `IExecBackend` con capacidades declaradas; `bash` y `ssh_exec` retirados sin alias
- [x] Descripción de tool generada con los targets de la config
- [x] Backend local: `maxBytes` que descarta sin matar, exit code real en Windows, cancelación estructurada
- [x] Contrato de fallo: `tool_error` recuperable con `countsAsFailure:false`; contador de reintentos consecutivo
- [x] Auditoría universal en `exec-audit.jsonl` (+ alias `ssh.auditLog` migrado por capa)
- [x] Redacción de salidas de tool con núcleo no desactivable y extras literales
- [x] Write-log de subagentes con clave canónica por target
- [x] Avisos de perfiles con tools retiradas en `/agents` y `stratum agents list`

**Entregable:** una sola superficie de ejecución con guardas, auditoría y redacción en un punto, base de los hitos de infraestructura 17–20.
