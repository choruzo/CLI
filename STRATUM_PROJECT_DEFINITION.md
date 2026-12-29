# Stratum CLI — Definición de Proyecto

> Agente CLI extensible de propósito general con foco en código, automatización DevOps y administración de infraestructura virtualizada.

---

## 1. Visión General

**Stratum CLI** es un agente de línea de comandos construido sobre un loop ReAct (Reason → Act → Observe) que evoluciona hacia una arquitectura multi-agente con soporte de plan-and-execute. El agente es agnóstico al proveedor de LLM, compatible con cualquier API OpenAI-compatible, y diseñado para crecer por capas — igual que su nombre sugiere.

### Principios de diseño

- **Composable por capas** — cada subsistema (memoria, tools, providers) es independiente y reemplazable.
- **Provider-agnostic** — OpenAI API compatible. Funciona con Claude (vía LiteLLM), Ollama, llama.cpp, vLLM, OpenAI y cualquier proxy compatible.
- **Local-first** — no requiere servicios externos para funcionar. Todo puede correr en local.
- **Extensible vía MCP** — cualquier herramienta externa se integra via Model Context Protocol.
- **Transparente** — el usuario puede auditar cada decisión, herramienta ejecutada y memoria almacenada.

---

## 2. Stack Tecnológico

| Capa | Tecnología | Justificación |
|---|---|---|
| Runtime | Node.js 22 LTS | Estable, ecosistema maduro, streams nativos |
| Lenguaje | TypeScript 5+ | Tipado fuerte, excelente DX, mismo stack que Claude Code |
| CLI Framework | Commander.js | Lightweight, bien mantenido, sin magia innecesaria |
| Terminal UI | Ink (React for CLIs) + Chalk | Componentes re-renderizables, spinners, layout |
| LLM Client | Cliente propio OpenAI-compatible | Máximo control, sin dependencias de SDK de terceros |
| MCP Client | @modelcontextprotocol/sdk | Protocolo oficial, compatibilidad total |
| Vector DB | better-sqlite3 + sqlite-vec | Embebida, sin servidor, embeddings nativos en SQLite |
| Embeddings | @xenova/transformers (ONNX local) | Embeddings locales sin API key |
| Build | tsup (esbuild-based) | Bundle rápido, ESM + CJS, single binary |
| Testing | Vitest | Rápido, TS nativo, compatible con ESM |
| SSH | ssh2 | Cliente SSH puro Node.js — exec, SFTP, agent forwarding, jump hosts. Sin dependencia del binario `ssh` del sistema. |
| Linting | ESLint + Prettier | Consistencia de código |

### Dependencias de producción clave

```json
{
  "commander": "CLI parsing",
  "ink": "Terminal UI reactiva",
  "chalk": "Colores y estilos terminal",
  "better-sqlite3": "SQLite embebido",
  "sqlite-vec": "Extensión vectorial para SQLite",
  "@modelcontextprotocol/sdk": "Cliente MCP",
  "@xenova/transformers": "Embeddings locales ONNX",
  "zod": "Validación de schemas (config, tools, memoria)",
  "undici": "HTTP client moderno para web fetch",
  "eventsource-parser": "Streaming SSE para LLM responses",
  "diff": "Generación de patches para edit_file",
  "glob": "File globbing para tools",
  "execa": "Shell execution con mejor API que child_process",
  "ssh2": "Cliente SSH puro Node.js: exec remoto, SFTP, agent forwarding, jump hosts",
  "keytar": "Acceso al keychain del SO para passwords SSH (opcional)"
}
```

---

## 3. Arquitectura del Agente — El Harness

El harness es el bucle central que convierte entrada del usuario en acciones y observaciones.

### 3.1 Diagrama de flujo principal

```
Usuario (input)
      │
      ▼
┌─────────────────────────────────────┐
│           StratumAgent              │
│                                     │
│  ┌──────────┐    ┌───────────────┐  │
│  │ Memory   │───▶│ SystemPrompt  │  │
│  │ Manager  │    │  Composer     │  │
│  └──────────┘    └───────┬───────┘  │
│                          │          │
│                          ▼          │
│                 ┌────────────────┐  │
│                 │ ProviderRouter │  │
│                 └───────┬────────┘  │
│                         │           │
│                         ▼           │
│              ┌──────────────────┐   │
│              │   LLM (stream)   │   │
│              └────────┬─────────┘   │
│                       │             │
│              ┌────────▼─────────┐   │
│              │  Response Parser │   │
│              └────────┬─────────┘   │
│                       │             │
│           ┌───────────▼──────────┐  │
│           │   Tool Call?         │  │
│           │   ├─ YES ──▶ ToolRegistry │
│           │   └─ NO  ──▶ Output  │  │
│           └──────────────────────┘  │
│                       │             │
│                  (loop / done)       │
└─────────────────────────────────────┘
```

### 3.2 Componentes del harness

#### `StratumAgent` (src/agent/core.ts)
Clase principal. Mantiene el estado de la sesión, orquesta todos los subsistemas y expone la interfaz `run(input: string): AsyncGenerator<AgentEvent>`.

```typescript
interface AgentConfig {
  provider: ProviderConfig;
  tools: ToolDefinition[];
  memory: MemoryConfig;
  maxIterations: number;       // límite de loops ReAct (default: 50)
  confirmDestructive: boolean; // pedir confirmación en ops destructivas
}
```

#### `ReactLoop` (src/agent/harness.ts)
Implementa el loop Reason → Act → Observe:

```
iteration N:
  1. Compose messages: [system] + [memory_context] + [conversation_history]
  2. Call LLM → stream response
  3. Parse: text | tool_call | stop
  4. If tool_call:
       a. Dispatch to ToolRegistry
       b. Append tool_result to messages
       c. Loop (N+1)
  5. If stop → emit final answer
```

#### `ProviderRouter` (src/providers/router.ts)
Abstrae todos los proveedores detrás de una interfaz única:

```typescript
interface CompletionRequest {
  messages: Message[];
  tools?: ToolSchema[];
  stream: boolean;
  model: string;
}

interface IProvider {
  complete(req: CompletionRequest): AsyncGenerator<CompletionChunk>;
  healthCheck(): Promise<boolean>;  // cableado en Hito 6; ver nota de status bar abajo
}
```

Providers soportados desde v1: `OpenAICompatible` (cubre Ollama, llama.cpp, vLLM, LiteLLM proxy, OpenAI, Anthropic vía proxy).

> **Indicador `●` de provider:** desde el **Hito 6**, `healthCheck()` (GET `{baseUrl}/models`, timeout 5 s) está cableado y la status bar hace polling en background cada ~30 s: el `●` izquierdo refleja el estado real del provider (verde = responde, rojo = no responde, gris = comprobando/desconocido), y se refresca tras `/model`, `/provider` o un fallback. *(Hitos 1-5: antes del cableado el indicador se basaba en el resultado de la última llamada al LLM, sin polling.)*

#### `ToolRegistry` (src/tools/registry.ts)
Registro central de herramientas. Soporta:
- Tools internas (built-in)
- Tools registradas dinámicamente por MCP servers
- Confirmación previa en tools marcadas como `destructive: true`

```typescript
interface ToolDefinition {
  name: string;
  description: string;
  schema: ZodSchema;          // validación de parámetros
  destructive?: boolean;      // requiere confirmación del usuario
  timeout?: number;           // ms, default 30000
  execute(params: unknown, ctx: ToolContext): Promise<ToolResult>;
}
```

---

## 4. Tools del Día 1

### 4.1 File System

| Tool | Descripción |
|---|---|
| `read_file` | Lee contenido de un archivo. Soporta offset/limit de líneas. |
| `write_file` | Crea o sobreescribe un archivo. |
| `edit_file` | Edición de precisión con `old_string → new_string`. Genera diff para revisión. |
| `list_directory` | Lista contenido de un directorio con metadatos. |
| `glob` | Encuentra archivos por patrón glob. |
| `grep` | Búsqueda por regex en archivos con contexto de líneas. |

### 4.2 Shell Execution

| Tool | Descripción |
|---|---|
| `bash` | Ejecuta comandos shell. Output streameado. Timeout configurable. Marca como `destructive` si contiene `rm`, `dd`, `mkfs`, etc. |

Política de seguridad: lista de patrones peligrosos → solicitud de confirmación explícita al usuario antes de ejecutar.

### 4.3 Web

| Tool | Descripción |
|---|---|
| `web_search` | Búsqueda web. Backend configurable: SerpAPI, Brave Search, DuckDuckGo scraping, Tavily. |
| `web_fetch` | Fetch de URL con extracción de texto limpio (sin HTML). Soporte de `Accept: text/markdown`. |

### 4.4 MCP Client

| Tool | Descripción |
|---|---|
| `mcp_list_tools` | Lista herramientas disponibles en los MCP servers conectados. |
| `mcp_call` | Invoca cualquier herramienta en un MCP server conectado. |

Los MCP servers se configuran en `.stratumrc.json` y se conectan al iniciar el agente. Sus tools se registran automáticamente en el `ToolRegistry`.

---

## 5. Arquitectura de Memoria

Sistema de memoria en tres capas, diseñado para ser transparente y auditable.

### Capa 1 — Project Memory (`STRATUM.md`)

Archivo markdown en la raíz del proyecto (o `~/.stratum/STRATUM.md` para memoria global). Se carga en el system prompt al iniciar cada sesión.

**Contenido típico:**
- Contexto del proyecto (stack, convenciones)
- Instrucciones permanentes al agente
- Restricciones y comportamientos preferidos

```markdown
# Stratum Memory

## Proyecto
Repositorio: mi-proyecto-devops
Stack: Ansible + VMware vSphere + Python

## Convenciones
- Siempre verificar antes de ejecutar comandos destructivos
- Comentarios en español
- Usar pathlib en lugar de os.path
```

### Capa 2 — Decision Store (`~/.stratum/memory/decisions.json`)

Decisiones importantes almacenadas durante el funcionamiento del agente como JSON estructurado.

```json
{
  "id": "dec_20260527_k3xP9q",
  "timestamp": "2026-05-27T10:30:00Z",
  "session_id": "sess_abc123",
  "type": "architectural",
  "title": "Usar sqlite-vec en lugar de Chroma",
  "content": "Se decidió sqlite-vec por ser embebido y sin dependencias de servidor. Chroma requería Docker.",
  "tags": ["database", "vectors", "infraestructura"],
  "importance": "high",
  "embedding_ref": "vec_dec_20260527_k3xP9q",
  "project": "stratum-cli"
}
```

**Generación de IDs:** `decisionStore.save()` genera el `id` con el formato `dec_YYYYMMDD_<nanoid6>` antes de escribir en disco (sin leer el JSON previo, sin riesgo de colisión entre sesiones concurrentes). El `embedding_ref` se deriva del `id` como `vec_${id}` y se asigna en el mismo paso; la capa vectorial usa ese string como clave al hacer el INSERT en sqlite-vec.

**Generación de IDs:** `decisionStore.save()` genera el `id` con el formato `dec_YYYYMMDD_<nanoid6>` antes de escribir en disco (sin leer el JSON previo, sin riesgo de colisión entre sesiones concurrentes). El `embedding_ref` se deriva del `id` como `vec_${id}` y se asigna en el mismo paso; la capa vectorial usa ese string como clave al hacer el INSERT en sqlite-vec.

**Tipos de decisión**: `architectural`, `tooling`, `convention`, `bug_fix`, `security`, `user_preference`.

### Capa 3 — Vector DB (`~/.stratum/memory/vectors.db`)

SQLite con extensión `sqlite-vec`. Las decisiones del JSON se embeben con un modelo ONNX local y se almacenan aquí.

**Flujo de recuperación:**
```
Query semántica del agente
        │
        ▼
Embedding del query (local ONNX)
        │
        ▼
Búsqueda KNN en sqlite-vec (top-K)
        │
        ▼
IDs de decisiones relevantes
        │
        ▼
Carga de entradas completas desde decisions.json
        │
        ▼
Inyección en contexto del agente
```

**Pipeline de escritura** (trigger: agente invoca `store_decision`):
```
Agente invoca store_decision (serialized: true)
        │
        ▼
decisionStore.save():
  1. Generar id = dec_YYYYMMDD_<nanoid6>
  2. Derivar embedding_ref = vec_${id}
  3. Append entrada completa a decisions.json
        │
        ▼
Generar embedding del content (ONNX local)
        │
        ▼
INSERT en sqlite-vec usando embedding_ref como clave
```

---

## 6. Configuración (`.stratumrc.json`)

**Expansión de variables de entorno:** los valores con formato `${VAR_NAME}` se expanden al cargar la config. Si la variable no está definida en el entorno, el proceso **aborta con error fatal** antes de arrancar, indicando qué variable falta:
```
Error: Variable de entorno requerida no definida: LITELLM_API_KEY
       Referenciada en: provider.providers.litellm-proxy.apiKey
```

**Seguridad de secretos:** los valores de `apiKey` **nunca se persisten** en los archivos de sesión (`~/.stratum/sessions/*.json`). En modo `--debug`, los headers `Authorization` se enmascaran como `Bearer sk-***...` en todos los logs. Ver §12.6 para el schema de sesión.

**Expansión de variables de entorno:** los valores con formato `${VAR_NAME}` se expanden al cargar la config. Si la variable no está definida en el entorno, el proceso **aborta con error fatal** antes de arrancar, indicando qué variable falta:
```
Error: Variable de entorno requerida no definida: LITELLM_API_KEY
       Referenciada en: provider.providers.litellm-proxy.apiKey
```

**Seguridad de secretos:** los valores de `apiKey` **nunca se persisten** en los archivos de sesión (`~/.stratum/sessions/*.json`). En modo `--debug`, los headers `Authorization` se enmascaran como `Bearer sk-***...` en todos los logs. Ver §12.6 para el schema de sesión.

```json
{
  "provider": {
    "default": "local-ollama",
    "providers": {
      "local-ollama": {
        "type": "openai-compatible",
        "baseUrl": "http://localhost:11434/v1",
        "model": "qwen2.5-coder:32b",
        "apiKey": "ollama"
      },
      "litellm-proxy": {
        "type": "openai-compatible",
        "baseUrl": "http://localhost:4000/v1",
        "model": "claude-sonnet-4-5",
        "apiKey": "${LITELLM_API_KEY}"
      }
    }
  },
  "memory": {
    "projectFile": "./STRATUM.md",
    "globalFile": "~/.stratum/STRATUM.md",
    "decisionsFile": "~/.stratum/memory/decisions.json",
    "vectorDb": "~/.stratum/memory/vectors.db",
    "embeddingModel": "Xenova/all-MiniLM-L6-v2",
    "retrievalTopK": 5
  },
  "tools": {
    "confirmDestructive": true,
    "bashTimeout": 30000,
    "webSearch": {
      "backend": "brave",
      "apiKey": "${BRAVE_API_KEY}"
    }
  },
  "mcp": {
    "servers": [
      {
        "name": "filesystem",
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/user/projects"]
      }
    ]
  },
  "ssh": {
    "hosts": {
      "bastion": {
        "host": "bastion.example.com",
        "port": 22,
        "user": "javi",
        "privateKey": "~/.ssh/id_ed25519"
      },
      "prod-web": {
        "host": "192.168.1.10",
        "port": 22,
        "user": "javi",
        "privateKey": "~/.ssh/id_ed25519",
        "jumpHost": "bastion",
        "confirmAll": true
      },
      "dev-server": {
        "host": "10.0.0.5",
        "port": 22,
        "user": "javi",
        "agentForwarding": true
      }
    }
  }
}
```

---

## 7. Estructura de Directorios

```
stratum-cli/
├── src/
│   ├── agent/
│   │   ├── core.ts            # StratumAgent — clase principal
│   │   ├── harness.ts         # ReactLoop — bucle Reason/Act/Observe
│   │   ├── planner.ts         # Plan-and-execute mode (Hito 7): present_plan/update_plan, allowlist
│   │   ├── plan-store.ts      # Persistencia incremental del plan en <proyecto>/.stratum/plans/ (Hito 7)
│   │   ├── orchestrator.ts    # Multi-agent orchestrator (Hito 8)
│   │   └── types.ts           # Tipos compartidos del agente
│   ├── providers/
│   │   ├── base.ts            # IProvider interface
│   │   ├── openai-compatible.ts # Cliente OpenAI-compatible universal
│   │   └── router.ts          # ProviderRouter — selección y fallback
│   ├── tools/
│   │   ├── registry.ts        # ToolRegistry
│   │   ├── fs/
│   │   │   ├── read.ts
│   │   │   ├── write.ts
│   │   │   ├── edit.ts
│   │   │   ├── list.ts
│   │   │   ├── glob.ts
│   │   │   └── grep.ts
│   │   ├── shell/
│   │   │   └── bash.ts
│   │   ├── web/
│   │   │   ├── search.ts
│   │   │   └── fetch.ts
│   │   ├── mcp/
│   │   │   ├── client.ts      # MCP client wrapper
│   │   │   └── bridge.ts      # MCP tools → ToolRegistry bridge
│   │   └── ssh/
│   │       ├── pool.ts        # SSHConnectionPool — conexiones persistentes por alias
│   │       ├── exec.ts        # ssh_exec tool
│   │       ├── sftp.ts        # ssh_upload / ssh_download tools
│   │       └── inventory.ts   # Carga y validación del inventario de hosts
│   ├── memory/
│   │   ├── manager.ts         # MemoryManager — orquesta las 3 capas
│   │   ├── project.ts         # Capa 1: STRATUM.md loader
│   │   ├── decisions.ts       # Capa 2: JSON decision store
│   │   └── vectors.ts         # Capa 3: sqlite-vec + embeddings
│   ├── cli/
│   │   ├── index.ts           # Entry point (commander.js)
│   │   ├── commands/
│   │   │   ├── chat.ts        # stratum chat — modo interactivo
│   │   │   ├── run.ts         # stratum run "task" — modo one-shot
│   │   │   ├── memory.ts      # stratum memory list/search/forget
│   │   │   └── config.ts      # stratum config get/set
│   │   └── ui/
│   │       ├── App.tsx        # Root Ink component
│   │       ├── ChatView.tsx   # Vista conversacional
│   │       ├── ToolCall.tsx   # Renderizado de tool calls
│   │       └── Spinner.tsx    # Loading states
│   └── config/
│       ├── schema.ts          # Zod schema de .stratumrc.json
│       └── loader.ts          # Carga y merge de config
├── STRATUM.md                 # Template de memoria de proyecto
├── package.json
├── tsconfig.json
├── tsup.config.ts
├── vitest.config.ts
└── .stratumrc.json.example
```

---

## 8. Comandos CLI

```bash
# Modo interactivo (REPL)
stratum chat

# Tarea one-shot (no interactivo)
stratum run "Analiza el código en ./src y encuentra posibles memory leaks"

# Con proveedor específico
stratum chat --provider litellm-proxy

# Gestión de memoria
stratum memory list                    # Lista decisiones almacenadas
stratum memory search "sqlite"         # Búsqueda semántica
stratum memory forget dec_20260527_001 # Elimina una decisión
stratum memory show                    # Muestra STRATUM.md activo

# Configuración (clave-valor)
stratum config get provider.default
stratum config set provider.default litellm-proxy

# Gestión de providers (wizard interactivo)
stratum provider add                   # Wizard guiado: tipo → URL → API key → modelo → activa el provider
stratum provider list                  # Lista providers configurados con estado de conectividad
stratum provider use <name>            # Cambia el provider activo sin tocar el archivo a mano
stratum provider remove <name>        # Elimina un provider de la config

# Inicialización y onboarding de proyecto
stratum init                           # Escanea el proyecto y genera/actualiza STRATUM.md
stratum init --force                   # Sobreescribe STRATUM.md sin preguntar por secciones manuales
stratum init --dry-run                 # Muestra el STRATUM.md que generaría sin escribirlo

# Diagnóstico del entorno
stratum doctor                         # Valida config, prueba conexión a providers y MCP servers, verifica modelo ONNX

# Gestión de sesiones
stratum sessions list                  # Lista sesiones guardadas con fecha y resumen
stratum sessions list --last 5         # Últimas 5
stratum sessions resume <id>           # Equivalente a stratum chat --resume <id>
stratum sessions delete <id>           # Elimina una sesión
stratum sessions prune --older 30d     # Limpia sesiones de más de 30 días
stratum sessions export <id>           # Exporta una sesión a un archivo JSON portable
stratum sessions export <id> --output ./backup.json
stratum sessions import <file>         # Importa una sesión desde un archivo exportado

# Actualizaciones
stratum update                         # Actualiza Stratum a la última versión publicada en npm
stratum update --check                 # Solo comprueba si hay versión nueva sin instalar
```

---

## 9. Hitos del Proyecto (Roadmap)

El [roadmap vigente](CLI-DOC/Roadmap.md) reúne la CLI, Desktop y Dot. Esta sección conserva el plan inicial y sus criterios de entrega.

### Hito 0 — Scaffolding del proyecto *(~2 días)* ✅
- [x] Inicializar proyecto TypeScript con tsup
- [x] CLI entry point con Commander.js
- [x] Sistema de configuración (`.stratumrc.json` + Zod schema)
- [x] Estructura de directorios base
- [x] Script de desarrollo con hot-reload
- [x] Vitest configurado

**Entregable:** `stratum --version` funciona. Config se carga correctamente.

---

### Hito 1 — Core Agent Loop *(~5 días)* ✅
- [x] `ProviderRouter` con cliente OpenAI-compatible
- [x] Streaming de responses (SSE parser)
- [x] `ReactLoop` básico (sin tools)
- [x] `ToolRegistry` con dispatch
- [x] Tools básicas: `read_file`, `write_file`, `bash`
- [x] System prompt base
- [x] Ink UI: ChatView con streaming

> **UI:** Implementar el esqueleto completo de la interfaz. Ver [§2 — Layout y Zonas](./STRATUM_UI_SPECIFICATION.md#2-layout-y-zonas), [§3 — Banner de Arranque](./STRATUM_UI_SPECIFICATION.md#3-estado-a--banner-de-arranque) (typewriter + transición), [§4.1 — Status Bar](./STRATUM_UI_SPECIFICATION.md#41-status-bar), [§4.2 — Área de Conversación](./STRATUM_UI_SPECIFICATION.md#42-área-de-conversación) (streaming text + cursor parpadeante), [§5.2 — Input Area](./STRATUM_UI_SPECIFICATION.md#52-input-area--comandos-y-autocompletado) (modo normal únicamente), [§6 — Paleta de Colores](./STRATUM_UI_SPECIFICATION.md#6-paleta-de-colores), [§8 — Animaciones](./STRATUM_UI_SPECIFICATION.md#8-animaciones-y-transiciones), [§10 — Atajos de Teclado](./STRATUM_UI_SPECIFICATION.md#10-atajos-de-teclado), [§11 — Mapeo a Componentes Ink](./STRATUM_UI_SPECIFICATION.md#11-mapeo-a-componentes-ink) (`App`, `Banner`, `ConversationView`, `StatusBar`, `StreamingText`, `InputArea`).

**Entregable:** `stratum chat` funciona. El agente puede leer archivos y ejecutar comandos básicos.

---

### Hito 2 — Memory Layer 1 ✅ *(cerrado 2026-06-11)*
- [x] `STRATUM.md` loader (proyecto + global)
- [x] Inyección en system prompt
- [x] `SessionContext`: historial de conversación
- [x] Compresión de contexto básica (truncation con resumen)
- [x] Comando `stratum memory show`
- [x] `stratum init` y `/init` — scan de proyecto y generación/actualización de `STRATUM.md` (ver §12.13)

> **UI:** El porcentaje de contexto en el status bar pasa a ser funcional (cambia de color según el umbral: verde / ámbar / rojo). Activar el comando `/memory show` en el input. Ver [§4.1 — Status Bar](./STRATUM_UI_SPECIFICATION.md#41-status-bar) (indicador de contexto %), [§5.2 — /comandos](./STRATUM_UI_SPECIFICATION.md#52-input-area--comandos-y-autocompletado) (`/memory show`).

**Entregable:** El agente recuerda el contexto del proyecto entre iteraciones dentro de una sesión.

> **Cierre:** la capa global (`~/.stratum/STRATUM.md`) y el orden de fusión global→proyecto de `getInjectableMemory()` quedaron cubiertos por tests (`src/memory/project.test.ts`: carga global vía `memory.globalFile`, fusión con separador `---`, `hasMemory()`, `reload()` tras `/init`). El status bar con umbrales de color (<60% verde, <85% ámbar, resto rojo) y `/memory show` están implementados en `StatusBar.tsx` y `App.tsx`.

---

### Hito 2.5 — Init Agent ReAct Explorer ✅ *(cerrado 2026-06-11 — resuelto con un diseño distinto al planificado)*

Mejora del comando `stratum init` para que el `STRATUM.md` generado capture contexto que un scan hardcodeado no puede detectar: entrypoints no convencionales, instrucciones en archivos existentes (`CLAUDE.md`, `.cursorrules`), patrones de arquitectura visibles solo leyendo código fuente.

#### Cómo se cerró realmente

El diseño híbrido original (scan determinista + `InitReActExplorer` acotado a 8 pasos + fase de síntesis + merge) **se descartó** en favor del enfoque puro de opencode: `stratum init` y `/init` inyectan `INITIALIZE_PROMPT` (adaptación de `initialize.txt` de opencode, en `src/agent/initialize-prompt.ts`) como mensaje de usuario del agente general, que explora libremente y escribe `STRATUM.md` directamente con `write_file`. El scan determinista (`init-agent.ts`) fue eliminado. La calidad no viene de un pipeline especial sino del stack completo (ver `stratum-init-fix-reporte.md` y `opencode-init-implementacion.md`):

- **Tools de exploración**: `glob`, `list_directory` y `grep` (nueva, ripgrep con fallback Node) registradas; descripciones alineadas con opencode incluyendo búsquedas especulativas en paralelo
- **`read_file` con contrato opencode**: líneas numeradas `N: contenido`, tope 2000 líneas, paginación via `offset`
- **Truncado genérico de tool results** (~30k chars, cabeza+cola) en `ToolDispatcher` para proteger el contexto de modelos locales
- **System prompt estilo `default.txt`** con bloque `<env>` dinámico (cwd, worktree, git, plataforma, fecha, model id)
- **Compresión conservadora durante init** (`compressionMode: 'conservative'`: umbral ≥92%, doble de rondas protegidas) — el valor del init está en el contexto acumulado y comprimirlo lo destruye
- **Detección de escritura real + auto-retry**: si el run termina sin un `write_file` exitoso a `STRATUM.md`, se reinyecta una instrucción directa una única vez; el mensaje final de la UI solo reporta éxito si hubo escritura

#### Items (mapeo al cierre)

- [x] Exploración libre con criterio de señal — vía `INITIALIZE_PROMPT` + agente general (sustituye a `InitReActExplorer`)
- [x] Preservación de archivos de instrucciones existentes (`CLAUDE.md`, `.cursorrules`, `AGENTS.md`) — instruido en el prompt y validado manualmente
- [x] UI: progreso de exploración en `/init` (`[N] tool...` vía `INIT_PROGRESS`) y en `stratum init` (stderr con duración por tool)
- [x] Tests: sustitución de placeholders (`initialize-prompt.test.ts`), formato de `read_file`, truncado de outputs, modo de compresión conservador
- [x] Tool `question` para la tanda única de preguntas al usuario que contempla el prompt de opencode (F7 del reporte) — cerrado 2026-08-27: tool de control (`src/tools/question.ts`) interceptada por el `ReactLoop` como `present_plan`, nunca despachada. Máximo 4 preguntas, una sola tanda por run (la segunda llamada → `tool_error` recuperable). El gate se resuelve con `RunOptions.onAskQuestions`: `<QuestionPrompt>` en el chat Ink (selector de opciones + texto libre, Esc omite), readline en `stratum run`/`stratum init` (`src/cli/ask-questions.ts`) y **sin TTY no hay callback** — el loop inyecta `<question_answers unavailable="true">` instruyendo a continuar con supuestos, nunca bloquea. Eventos `questions_asked`/`questions_answered`; visible también en Fase 1 de plan (`PLAN_ALLOWLIST`) y oculta a los subagentes (la TTY es del padre). Bloque "Asking the user" añadido al `INITIALIZE_PROMPT`. Verificado de punta a punta con el modelo local (`qwen3.6-35b-a3b` vía LiteLLM): (a) `stratum run` sin TTY — el modelo llama `question`, el loop la intercepta y el agente continúa con supuestos; (b) gate resuelto con respuestas — el modelo emite la tanda con opciones y usa las respuestas inyectadas en su salida final
- ~~`InitReActExplorer` / `ExplorerFindings` / `synthesize()` / evento `explorer_step`~~ — descartados con el cambio de diseño

**Entregable validado** (A/B manual sobre FinControl, qwen3-9b vía LiteLLM): el `STRATUM.md` generado preserva las instrucciones del `CLAUDE.md` existente, documenta los límites entre servicios del monorepo (backend/frontend/ml-service) y contiene comandos exactos verificables sin relleno genérico, a nivel comparable al `AGENTS.md` de opencode.

---

### Hito 3 — Tools completos Day 1 ✅ *(cerrado 2026-06-11)*
- [x] `edit_file` con diff patches — reemplazo exacto `old_string → new_string` con validación de unicidad, `replace_all` opcional y unified diff generado con LCS propio (`fs/diff.ts`, sin dependencias)
- [x] `list_directory`, `glob`, `grep` — cerradas previamente en el Hito 2.5
- [x] `web_search` + `web_fetch` — metabúsqueda: DuckDuckGo (HTML scraping, sin API key) + Tavily (si hay key), unificación de URLs, dedupe por URL normalizada y re-rank con Reciprocal Rank Fusion → top 10 al agente. `web_fetch` con `Accept: text/markdown` preferente, límite 5 MB y conversor HTML→markdown propio (`web/html-to-text.ts`)
- [x] Safety check en `bash` (patrones destructivos) — predicado `isDestructive()` por llamada con `tools.destructivePatterns`, matching por palabra completa (no marca `formidable` ni `rmdir_helper`)
- [x] Confirmación interactiva en tools destructivas — fase de confirmación secuencial en el `ToolDispatcher` previa a la ejecución; `<DestructiveConfirm>` en chat (S/N/!), readline en `stratum run`, deny automático en piped/CI (§12.5); `!` activa allow-all de sesión
- [x] Timeout y cancelación de tools — `AbortSignal.any(usuario, timeout)` pasado a `execute()` + `Promise.race` como red de seguridad para tools que ignoren el signal
- [x] ToolCall UI (renderizado de tool calls en Ink) — 4 estados (`pending`/`running`/`completed`/`error`), spinner `◌◎●◉○`, timer 100ms, foco con Tab/Shift+Tab (`▶`), expansión con Space (máx. 10 líneas + `[+N more lines]`); el último turno se mantiene fuera de `<Static>` para seguir siendo interactivo
- [x] Markdown rendering de respuestas del agente — `<MarkdownText>` dual-mode (`StreamingText` durante streaming → swap en `done`), `marked.lexer` + renderer recursivo a componentes Ink (`markdown/renderTokens.tsx`), `<CodeBlock>` con `cli-highlight`, `<InlineCode>`, fallback plano para elementos no soportados

> **UI:** El bloque de tool calls y el markdown rendering son las piezas centrales de este hito. Implementar los cuatro estados de tool call (`pending`, `running`, `completed`, `error`), el spinner animado, el timer incremental, el toggle de expansión con output colapsable, y el prompt de confirmación para operaciones destructivas. Implementar también el sistema dual-mode de renderizado de markdown: `<StreamingText>` durante la generación, `<MarkdownText>` (usando `marked` + Ink components) al recibir el evento `done`. Ver [§5.1 — Tool Call Block — Estados](./STRATUM_UI_SPECIFICATION.md#51-tool-call-block--estados) (todos los estados y el bloque expandido), [§5.3 — Renderizado de Markdown](./STRATUM_UI_SPECIFICATION.md#53-renderizado-de-markdown-en-respuestas-del-agente) (dual-mode, estructura de componentes, elementos soportados), [§8 — Animaciones](./STRATUM_UI_SPECIFICATION.md#8-animaciones-y-transiciones) (spinner + timer + transición StreamingText→MarkdownText), [§11 — Mapeo a Componentes Ink](./STRATUM_UI_SPECIFICATION.md#11-mapeo-a-componentes-ink) (`ToolCallBlock`, `MarkdownText`, `CodeBlock`).

**Entregable:** Agente con toolset completo del día 1. Puede realizar tareas de código completas.

---

### Hito 3.5 — Provider & Model UX ✅ *(cerrado 2026-06-12)*

Eliminar la necesidad de editar `.stratumrc.json` a mano para configurar providers o cambiar de modelo. Todo gestionable desde la CLI y desde comandos de sesión.

#### Comando `stratum provider add` — wizard interactivo

Flujo paso a paso con selección por teclado (Ink `<SelectInput>`):

1. **Tipo de provider** — menú: `Ollama (local)`, `LiteLLM proxy`, `OpenAI`, `vLLM`, `Otro (OpenAI-compatible)`
2. **Base URL** — input de texto con valor por defecto según el tipo elegido (ej. `http://localhost:11434` para Ollama)
3. **API key** — input enmascarado; se omite si el tipo no lo requiere (Ollama local)
4. **Nombre del provider** — alias libre que se usará en la config (ej. `mi-ollama`, `litellm-prod`)
5. **Fetch de modelos** — llamada al endpoint `/models` del provider; si falla, permite entrada manual
6. **Modelo por defecto** — menú con los modelos devueltos por la API (o entrada libre)
7. **¿Activar ahora?** — confirma si este provider pasa a ser el activo
8. **Escritura en `.stratumrc.json`** — añade el bloque `providers[name]` y opcionalmente actualiza `provider.default`; hace backup del archivo antes de modificar (`.stratumrc.json.bak`)

Si `.stratumrc.json` no existe, el wizard lo crea desde cero. Si ya hay providers configurados, el nuevo se añade sin tocar los existentes.

#### Comando `/model` — selector de modelo en sesión

Comando de sesión (disponible en el input area junto a `/memory`, `/tools`, etc.) que permite cambiar el modelo activo sin salir de `stratum chat`:

1. Llama al endpoint `/models` del provider activo
2. Muestra lista navegable con el modelo actual marcado
3. Al confirmar, actualiza el provider en caliente para la sesión actual (sin reiniciar)
4. No modifica `.stratumrc.json` — el cambio es solo para la sesión en curso

Si se quiere persistir el cambio: `stratum config set provider.default.<name>.model <model>` o volver a correr `stratum provider add`.

#### Comando `/config_provider` — edición guiada del provider activo

Comando de sesión que abre el mismo wizard de `stratum provider add` pero pre-rellenado con los valores actuales del provider activo, permitiendo editar cualquier campo (URL, API key, modelo) y guardar los cambios en `.stratumrc.json`.

#### Items

- [x] `src/cli/commands/provider.tsx` — subcomandos `add`, `list`, `use`, `remove` (`.tsx` porque `add` monta el wizard Ink)
- [x] `ProviderWizard` — componente Ink con flujo de pasos; selección por teclado con `SelectList` propio (`src/cli/ui/components/SelectList.tsx`, sin dependencia ink-select-input), `TextInput` para URL/alias, `MaskedInput` propio (`mask="*"` sobre `TextInput` propio) para API key. Lógica pura testeable en `src/cli/ui/wizard-logic.ts` (presets de tipos, validaciones, `discoverModels` con fallback)
- [x] `fetchModels(baseUrl, apiKey)` en `src/providers/utils.ts` — GET `{baseUrl}/models`, timeout 5s, `fetchFn` inyectable para tests; el fallback graceful a entrada manual vive en `discoverModels()`
- [x] Backup automático `.stratumrc.json` → `.stratumrc.json.bak` antes de cualquier escritura — `src/config/writer.ts` (`upsertProvider`/`removeProvider`/`setDefaultProvider`), que opera sobre el JSON **crudo** para preservar placeholders `${VAR}` sin expandir en disco. Si no existe ningún `.stratumrc.json`, el wizard crea el global `~/.stratum/.stratumrc.json`
- [x] Comando de sesión `/model` — overlay con `SelectList`, modelo actual marcado `(actual)`, cambio en caliente solo-sesión vía `agent.switchModel()` → `ProviderRouter.switchModel()`
- [x] Comando de sesión `/config_provider` — mismo wizard en modo `edit`, pre-rellenado con los valores crudos del provider activo (`readRawProvider`); al guardar aplica también en caliente (`agent.reconfigureProvider()` con env vars expandidas)
- [x] Cambio en caliente sin reiniciar — resuelto con `ProviderRouter.switchModel()/reconfigure()` + métodos en `StratumAgent` (reconstruyen el system prompt) en lugar del hook `useModelSwitcher` planificado; el `ReactLoop` lee `router.model` al inicio de cada `run()`, así que el cambio aplica al siguiente turno
- [x] `stratum provider list` — tabla alias/tipo/baseUrl/modelo/estado, ping `healthCheck()` en paralelo (● verde/rojo), `▶` marca el activo
- [x] Tests (29 nuevos): `providers/utils.test.ts` (200 OK, sin Authorization con key vacía, HTTP 404, shape inválido), `cli/ui/wizard-logic.test.ts` (Ollama mock 200 OK, provider sin `/models` → fallback manual, presets, validaciones), `providers/router.test.ts` (cambio de modelo en sesión, no-mutación de la config en disco, reconfigure), `config/writer.test.ts` (backup, preservación de `${VAR}` y del resto de la config, remove con promoción de default), `cli/ui/session-commands.test.ts` (filtrado del panel §5.2)

**Extra implementado:** panel de autocompletado de `/comandos` completo (UI §5.2) — `CommandPalette.tsx` + registro central `session-commands.ts`: filtrado substring en tiempo real, máx. 8 ítems, ↑↓ con wrap, Tab completa, Enter ejecuta, Esc cierra; comando `/help`. Los hitos 4-6 solo tienen que añadir entradas a `SESSION_COMMANDS`.

> **UI:** El wizard es la pieza central. Reutilizar los patrones de confirmación interactiva de Hito 3. El `/model` y `/config_provider` se añaden al autocompletado del `InputArea`. Ver [§5.2 — /comandos](./STRATUM_UI_SPECIFICATION.md#52-input-area--comandos-y-autocompletado).

**Dependencia:** Requiere los patrones de UI interactiva de Hito 3 (confirmación, Ink input components).

**Entregable:** Un usuario nuevo puede configurar su primer provider y elegir modelo sin abrir ningún archivo. Un usuario existente puede cambiar de modelo en mitad de una sesión con `/model`.

---

### Hito 4 — MCP Client *(~4 días)* ✅ *(cerrado 2026-06-15; 4.1 el 2026-06-16)*
- [x] Integración `@modelcontextprotocol/sdk`
- [x] Conexión a MCP servers desde `.stratumrc.json`
- [x] Auto-registro de MCP tools en `ToolRegistry`
- [x] Listado de tools MCP disponibles
- [x] Comando `stratum mcp list`

> **UI:** Cubrir el estado de error específico de MCP en el tool call block (`tool_error` con mensaje "MCP server unavailable") y activar `/tools` en el autocompletado del input. El indicador `●` del status bar refleja también la conectividad de MCP servers. Ver [§5.1 — estado `error`](./STRATUM_UI_SPECIFICATION.md#51-tool-call-block--estados), [§4.1 — Status Bar](./STRATUM_UI_SPECIFICATION.md#41-status-bar) (indicador de conexión), [§5.2 — /comandos](./STRATUM_UI_SPECIFICATION.md#52-input-area--comandos-y-autocompletado) (`/tools`).

**Entregable:** Cualquier MCP server se puede conectar y sus tools son utilizables por el agente.

---

### Hito 5 — Memory Layers 2 y 3 ✅ *(cerrado 2026-06-16)*
- [x] `DecisionStore`: schema JSON + CRUD (`src/memory/decisions.ts`, escritura atómica, id `dec_YYYYMMDD_<nanoid6>`)
- [x] Detección automática de decisiones importantes (LLM-based) (`src/memory/extractor.ts`, background tras cada respuesta, parsing tolerante a `<think>`/fences)
- [x] Pipeline de embedding con `@xenova/transformers` (ONNX local) (`src/memory/embeddings.ts`, lazy load + warm-up + guard de symlinks Windows; además endpoint HTTP `/v1/embeddings` opcional con fast-fail)
- [x] `sqlite-vec` setup e integración (`src/memory/vectors.ts`, tabla `vec0` cosine vía import dinámico; fallback brute-force JS persistente cuando las deps nativas no están)
- [x] Búsqueda semántica KNN (`DecisionMemory.search`, umbral de recuperación independiente del de dedup)
- [x] Inyección de memoria relevante en context (tool `recall_decisions`; el agente decide cuándo recuperar)
- [x] Comandos `stratum memory list/search/forget` (`src/cli/commands/memory.ts`)
- [x] UI: `/memory list/search/forget` en el autocompletado (`session-commands.ts`) y manejados en `App.tsx`; indicador discreto al recuperar memoria (evento `memory_retrieved` emitido en `harness.ts` y manejado en el reducer); warm-up ONNX cableado en `chat` (`memory.embeddingWarmup`)
- [x] Build saludable: `@xenova/transformers`, `better-sqlite3` y `sqlite-vec` marcados como `external` en `tsup.config.ts` (resolución dinámica en runtime)

> **UI:** Activar los comandos `/memory list`, `/memory search` y `/memory forget` en el autocompletado. Añadir indicador visual discreto cuando el agente recupera memoria semántica (evento `memory_retrieved` del `AgentEvent` schema). Mostrar la barra de progreso de descarga del modelo ONNX en el primer arranque. Ver [§5.2 — /comandos](./STRATUM_UI_SPECIFICATION.md#52-input-area--comandos-y-autocompletado) (`/memory list/search/forget`), [§11 — Mapeo a Componentes Ink](./STRATUM_UI_SPECIFICATION.md#11-mapeo-a-componentes-ink) (evento `memory_retrieved`), [§15 — Consideraciones Windows vs Linux](./STRATUM_UI_SPECIFICATION.md#15-consideraciones-windows-vs-linux) (carga ONNX).

**Entregable:** El agente recuerda decisiones entre sesiones y puede recuperarlas semánticamente.

---

### Hito 6 — Multi-provider Polishing *(~3 días)* ✅ *(cerrado 2026-06-18)*
- [x] Soporte Ollama / vLLM / llama.cpp / LiteLLM vía cliente OpenAI-compatible (todos comparten `/chat/completions`, `/models`, `/embeddings`)
- [x] Detección de capacidades del backend (`detectCapabilities`/`classifyBackendByUrl` en `providers/utils.ts`): clasifica el backend y detecta si `/models` está soportado; cuando no lo está (p. ej. llama.cpp), `/model` ofrece entrada manual con aviso
- [x] LiteLLM proxy routing (genérico OpenAI-compatible; los modelos se descubren en vivo, sin escribirlos en config)
- [x] Provider health check con polling en background (~30 s, no bloqueante)
- [x] Fallback automático a provider secundario (**automático por orden**: `ProviderRouter.advanceProvider()`; conmuta solo si el activo falla antes de emitir tokens, con notificación inline `provider_fallback`)
- [x] Comando `stratum providers list` (alias de `provider list`) con estado de conectividad
- [x] `/provider <name>` para cambiar de provider en sesión + autocompletado; `/model` descubre modelos en vivo (no depende de la config) y permite entrada manual

> **UI:** El indicador `●` izquierdo del status bar refleja el estado del provider en tiempo real (verde / rojo / gris según health check); MCP pasa a tener su propio segmento `mcp ●`. El `/provider <name>` se añade al autocompletado (`/model` y `/config_provider` ya operativos desde Hito 3.5). En caso de fallback automático, se notifica al usuario con un mensaje inline (`warning` → `provider_fallback`) en el área de conversación. Ver [§4.1 — Status Bar](./STRATUM_UI_SPECIFICATION.md#41-status-bar) (indicador de conexión), [§5.2 — /comandos](./STRATUM_UI_SPECIFICATION.md#52-input-area--comandos-y-autocompletado) (`/provider`, `/model`).

**Entregable:** El agente funciona de forma transparente con cualquier backend LLM.

> **Nota de diseño (fallback por orden):** el orden de fallback es el provider por defecto primero y luego el resto en el orden de declaración en `.stratumrc.json`. El estado de fallback se reinicia al inicio de cada turno (`resetFallback()` en `core.run()`), de modo que el primario se reintenta en cada turno aunque haya fallado en el anterior; dentro de un mismo turno, una vez se conmuta, no se vuelve a probar el provider fallido. No se hace fallback a mitad de stream (si ya se emitieron tokens, el error es fatal).

---

### Hito 7 — Plan & Execute Mode *(~7 días)* ✅ (cerrado 2026-06-19)
- [x] `Planner`: fase de planificación read-only en el loop ReAct (modo `plan`, `PLAN_MODE_PROMPT`, allowlist) que cierra con la tool `present_plan` (análoga a `ExitPlanMode`)
- [x] Representación de plan (`Plan`/`PlanStep` con estados `pending/in_progress/done/skipped`)
- [x] Checkpoints de aprobación del usuario (gate Fase 2 vía `RunOptions.onApprovePlan`)
- [x] Ejecución paso a paso (`update_plan` → `plan_step_update`) con edición del plan en la aprobación (inline)
- [x] Flag `--plan` (+ `--yes`/`--approve-plan`) en `stratum run`
- [x] UI de plan en Ink (`PlanView`, `PlanApproval`, `PlanSteps`, badge `◑ PLAN`/`▸ EXEC`)
- [x] Persistencia incremental en `.stratum/plans/` + reanudación de plan `in_progress` en `chat --resume`

> **UI:** ⚠️ *La especificación de UI actual no cubre este modo — requiere extensión de `STRATUM_UI_SPECIFICATION.md` antes de comenzar la implementación.* Necesita diseñar: vista de plan (lista numerada de pasos con estado `pending / in_progress / done / skipped`), prompt de aprobación interactivo (aprobar / editar / rechazar), y la transición de la vista de plan a la vista de conversación durante la ejecución. Activar `/plan` en el autocompletado. Ver [§5.2 — /comandos](./STRATUM_UI_SPECIFICATION.md#52-input-area--comandos-y-autocompletado) (`/plan`). 5.4 Modo Plan & Execute

**Entregable:** `stratum run --plan "task"` o dentro de la CLI /plan "task" muestra plan, pide aprobación, ejecuta paso a paso

---

### Hito 8 — Multi-agent Foundation *(~10 días)* ✅ *(8C cerrado 2026-08-20)*

Diseño completo y vinculante en **§12.16**. No hay `Orchestrator` ni clases `CodeAgent`/`ShellAgent`/`ResearchAgent`: un subagente es una instancia del mismo `ReactLoop` con contexto aislado, lanzada por la tool de control `delegate_task` (interceptada por el loop, como `present_plan`); las especializaciones son **perfiles** (ficheros `~/.stratum/agents/<name>.md`), no subclases. Se entrega en tres sub-hitos incrementales:

**8A — Delegación mínima** ✅ (2026-06-20)
- [x] Tool de control `delegate_task` (interceptada por el loop, no despachada)
- [x] Subagente = `ReactLoop` con contexto aislado, **router propio**, profundidad = 1 *enforced*
- [x] **Ejecución estrictamente secuencial** (concurrencia = 1)
- [x] `SubagentResult` estructurado + truncado (~30k vía `truncate.ts`)
- [x] `ProfileLoader` (perfiles como ficheros; `profile: z.string()` validado en runtime)
- [x] UI: bloque colapsable estilo `ToolCallBlock`

**8B — Robustez** ✅ (2026-08-20)
- [x] Cancelación (signal encadenado) y propagación de errores (fallo del hijo ≠ caída del padre)
- [x] Presupuestos: `maxIterations`/`timeoutMs` duros, `maxTokens` best-effort (`RunOptions.maxTokens`, `tokensUsed`)
- [x] Logs (`agent.subagent`) + persistencia best-effort de resultados (`session/subagent-store.ts`)
- [x] Reanudación: hijo a medias → `interrupted`, el padre verifica antes de reintentar (no reejecución automática)
- [x] Write-log de escrituras por subagente; tests de integración (`subagent-8b.test.ts`)

**8C — UX y especialización** ✅ (cerrado)
- [x] Ejecución **paralela** acotada por semáforo (`maxConcurrency`) + mutex (confirmaciones, memoria)
- [x] Evento `subagent_event` + árbol Ink (`<AgentTree>`) con tool calls anidados + inspector `/subagents`
- [x] Detección de conflictos de fichero (best-effort vía write-log, incl. inferencia de `bash`)
- [x] Perfiles `code` / `shell` / `research` afinados

> **UI:** ✅ *Implementado.* 8A usa el bloque colapsable (`<SubagentBlock>`, **§5.5**). 8C monta el árbol vivo (`<AgentTree>`, **§5.6**: tool calls anidados vía `subagent_event`, marcador `▶`, resumen agregado, confirmaciones serializadas por mutex, conflictos de fichero, prefijos `[sub perfil#n]` en `stratum run`) cuando hay >1 subagente en el turno, y el inspector read-only `/subagents` (**§5.7**: `<SubagentView>`, `focusState='subagent-view'`, solo `/quit`/`Esc`).

**Entregable (incremental):** 8A — el agente delega una subtarea aislada y consume su resultado; 8C — tareas complejas se distribuyen entre subagentes por perfil con resultados agregados.

---

### Hito 9 — SSH Nativo *(~7 días)* ✅ *(cerrado 2026-08-27)*

El diferenciador operacional de Stratum: capacidad SSH integrada en el loop ReAct sin depender del binario `ssh` del sistema. El agente puede administrar infraestructura remota con la misma naturalidad con que maneja archivos locales.

- [x] `SSHConnectionPool`: pool de conexiones persistentes por alias de host (`pool.ts`, mapa `inflight` como mutex de establecimiento)
- [x] Tool `ssh_exec`: ejecución remota con detección de patrones destructivos (`exec.ts`, reutiliza `commandIsDestructive` de `bash`)
- [x] Tools `ssh_upload` / `ssh_download`: transferencia de ficheros vía SFTP (`sftp.ts`)
- [x] Inventario de hosts en `.stratumrc.json` + Zod schema de validación (`SSHHostSchema`, con `superRefine` de auth/strict/jumpHost)
- [x] Autenticación: clave privada (con passphrase), SSH agent del sistema, password, jump hosts. Secretos vía `env:` (ver nota sobre `keychain:`)
- [x] Reconexión automática con backoff 2s → 4s → 8s si la conexión cae durante la sesión
- [x] Comando `stratum ssh list` — lista hosts con estado de conectividad en tiempo real (+ `stratum ssh trust`)
- [x] Limpieza de conexiones en el ciclo de SIGINT (`closeSshPool` en `chat`/`run`, integrado en §12.12)
- [x] Verificación de host key (TOFU / `strict` / `insecure`) con `~/.stratum/known_hosts.json`
- [x] Log de auditoría JSONL con rotación a 10 MB

> **UI:** ✅ *Implementado* (**§5.8** de STRATUM_UI_SPECIFICATION.md). `<ToolCallBlock>` muestra el host remoto como contexto en las tools SSH (`⌗ alias` en los cuatro estados) e indica la latencia pintando la duración en `warning` cuando `durationMs > 1000`. Las confirmaciones (patrón destructivo, `confirmAll` y gate TOFU) reutilizan `<DestructiveConfirm>` de §12. El comando `stratum ssh list` funciona sin UI Ink (plain text), igual que `stratum init`.

**Entregable:** El agente puede ejecutar comandos y transferir ficheros en hosts remotos del inventario, sin binarios del sistema. Administración de infraestructura VMware/Linux desde el loop ReAct.

### Hito 16 — Ejecución unificada, auditoría universal y redacción de salidas ✅ *(cerrado 2026-09-15)*

Primer bloque de `CLI-DOC/Orientacion-Infraestructura.md` (Hitos 10–15 —cierre de la UI base, disciplina operativa, skills y riesgo, TDD y panel de cambios, transversales de prompting, perfiles de agente—: ver `.claude/docs/hitos.md`). Spec vinculante en **§12.17**.

- [x] `ExecutionTarget` (`local` | `ssh:<alias>`; `container`/`pod`/`winrm` reservados) y tool `exec` sobre `IExecBackend` con capacidades declaradas
- [x] `bash` y `ssh_exec` retirados sin alias; `ssh_upload`/`ssh_download` se mantienen
- [x] Auditoría universal de comandos (`tools.auditLog` → `~/.stratum/logs/exec-audit.jsonl`)
- [x] Redacción de secretos en la salida de las tools antes de entrar al historial
- [x] Contrato de fallo de `exec` (`countsAsFailure:false`) y contador de reintentos consecutivo (§12.3)

**Entregable:** una sola superficie de ejecución con guardas, auditoría y redacción en un único punto — el sustrato de los hitos de infraestructura 17–20.

### Hito 17 — Entornos con blast radius, read-only y perfil de sesión ✅ *(cerrado 2026-09-23)*

Segundo bloque de `CLI-DOC/Orientacion-Infraestructura.md` (§3, §5 y §10.5). Spec vinculante en **§12.18**.

- [x] Sección `environments` en `.stratumrc.json`: `match` por glob, `tier`, `policy` (`allow`/`ask`/`confirm-always`), `requirePlan`, `readOnly`, `confirmation` (`typed`/`simple`)
- [x] Clasificador read-only de comandos (`tools/readonly-commands.ts`) y efectos por llamada (`callEffects`)
- [x] Modo read-only de sesión (`--read-only`, `/readonly`), inapelable y heredado por subagentes; la Fase 1 del modo plan admite `exec` read-only
- [x] `requirePlan`: escalada a modo plan en el mismo turno
- [x] Confirmación con nombre (`<DestructiveConfirm>` tecleado, readline en `run`; Desktop deniega)
- [x] Perfil de sesión (`code`/`infra`/`full`/`auto` + propios), `--profile`/`--infra`/`--code`, `/profile`
- [x] Badges de entorno, `RO` y perfil en `StatusBar`; `/env`

**Entregable:** el mismo comando se trata distinto según dónde cae, y soltar el agente en un sistema real tiene un modo de solo observación que ninguna aprobación puede saltarse.

### Hito 18 — Observación de infraestructura ✅

Lecturas locales y SSH con `sys_inspect`, `net_probe`, `service_status` y `log_query`. La
sección 12.27 describe los contratos y los límites de las lecturas.

### Hito 19 — Diagnóstico de incidentes ✅

Registro de hipótesis y evidencias en el loop, perfiles de triaje, reanudación e informe
Markdown local. Ver la [guía de uso](stratum-cli/docs/diagnosis.md) y la sección 12.27.

### Hito 19.1 — Diagnóstico autónomo de solo lectura ✅

Inventario SSH administrable, lectura de GPU, comparación histórica de mediciones y
post mortem con hipótesis contrastadas. Ver §12.29.

### Hito 19.2 — Incidentes con varias causas ✅

Triaje de solo lectura por especialidad o carga, cronología de señales, antecedentes
con soluciones registradas por el operador y revisión automática del post mortem.
Ver §12.30 y el [laboratorio de autonomía](stratum-cli/docs/diagnosis.md#laboratorio-de-autonomía).

### Hito 19.3 — Diagnóstico distribuido y propuestas reversibles ✅

Triaje distribuido entre servidores SSH, contraste de dependencias y revisión de
contradicciones. Propuestas de actuación con criterio de éxito y reversión. Ver
§12.31 y el [laboratorio con causas ocultas](stratum-cli/docs/diagnosis.md#laboratorio-con-causas-ocultas).

### Hito 19.4 — Diagnóstico y verificación de recuperación en Docker ✅

Diagnóstico adaptativo de un contenedor, cierre ante falta de progreso y
verificación pasiva tras una intervención del operador. El laboratorio
contrasta el post mortem con averías reales en contenedores desechables.
Ver §12.32 y la [guía de recuperación](stratum-cli/docs/diagnosis.md#verificar-la-recuperación-en-docker).

### Hito 19.5 — Diagnóstico autónomo y verificación remota ✅

Verificación de servicios, contenedores Docker y pods en local y por SSH.
Seguimiento de recaídas, intervenciones del operador y exportación del post mortem.
Ver §12.33 y la [guía de seguimiento](stratum-cli/docs/diagnosis.md#seguimiento-de-servicios-contenedores-y-pods).

### Hito 19.6 — Seguimiento prolongado y memoria de intervenciones ✅

Series reanudables en primer plano, correlación de incidentes por señales
actuales y resultados de intervenciones con verificación independiente.
Ver §12.34 y la [guía de memoria de intervenciones](stratum-cli/docs/diagnosis.md#seguimiento-prolongado-y-memoria-de-intervenciones).

### Hito 19.7 — Memoria aplicada al razonamiento ✅

El agente consulta qué lecturas ayudaron en incidentes comparables, contrasta
las intervenciones con el fallo actual y registra los motivos de su elección
o abstención. Ver §12.35 y la [guía de diagnóstico](stratum-cli/docs/diagnosis.md#memoria-aplicada-al-razonamiento).

### Hito 20.1 — Docker, Podman y Kubernetes ✅

Lecturas tipadas en el contexto activo y presentación del motor, contexto y espacio
de nombres en el terminal. Ver §12.29.

### Hitos de clientes y asistente

El roadmap siguió en el plano de control y en Dot, con hitos M0–M20 (anfitrión de sesión, protocolo, daemon `stratumd`, aprobaciones, pausa, traspaso, conversación duradera, Desktop como cliente, la caja, el `companion`, computer use, rutinas, conectores, canales, memoria estructurada y el catálogo de conectores propios del `companion`). Su definición y estado están en `docs/PRD_STRATUM_DOT.md` (M0–M12 en sus secciones propias, M13–M20 en §23.11); las specs vinculantes que tocan el runtime, en §12.19–§12.25 de este documento.
---

## 10. Continuación del proyecto

Los hitos 0–19 de la CLI están completos. Para cambios compartidos entre clientes,
consultar la [arquitectura](docs/STRATUM_CLIENT_ARCHITECTURE.md) y el
[contrato del daemon](docs/protocol.md). Las fases del asistente están en el
[PRD de Dot, §23](docs/PRD_STRATUM_DOT.md).

---

## 11. Decisiones Técnicas Clave

| Decisión | Elección | Alternativas descartadas | Razón |
|---|---|---|---|
| LLM client | Propio (OpenAI-compat) | ai-sdk, openai npm | Control total, sin lock-in |
| Terminal UI | Ink | blessed, terminal-kit | React mental model, componentes |
| Vector DB | sqlite-vec | Chroma, Qdrant, PGVector | Embebido, sin servidor, portable |
| Embeddings | ONNX local (@xenova) | OpenAI embeddings API | Sin API key, privado, offline |
| Config | .stratumrc.json + Zod | dotenv, yaml | Tipado, validación en runtime |
| Shell tool | execa | child_process directo | API async limpia, manejo de errores |
| Build | tsup | tsc, webpack, rollup | Rápido, zero-config, ESM+CJS |
| SSH client | ssh2 | binario `ssh` del sistema, node-forge | Puro Node.js, sin dependencias del SO; soporta SFTP, agent forwarding y jump hosts en Windows/Linux/macOS sin configuración extra |

---


## 12. Especificaciones Técnicas Detalladas

Esta sección resuelve los puntos de ambigüedad identificados antes de comenzar el desarrollo. Cada decisión está justificada y es vinculante para la implementación.

---

### 12.1 — Schema de `AgentEvent`

Todos los módulos que consuman el generador `StratumAgent.run()` deben depender de esta definición y solo de esta.

```typescript
// src/agent/types.ts

type AgentEvent =
  | { type: 'text_delta';       delta: string }
  | { type: 'tool_call_start';  id: string; name: string; input_so_far: string }
  | { type: 'tool_call_ready';  id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result';      id: string; name: string; result: string; durationMs: number; document?: string }
  | { type: 'tool_error';       id: string; name: string; error: string; recoverable: boolean;
      executed?: boolean;           // Hito 16 — la tool llegó a ejecutarse
      blocked?: ToolBlockSource }   // Contrato-1 — el runtime la vetó antes de ejecutarla
  | { type: 'memory_retrieved'; decisions: DecisionEntry[] }
  | { type: 'thinking';         text: string }          // fragmento del razonamiento (§12.2); no entra en el historial
  | { type: 'plan_proposed';    plan: Plan }            // Hito 7 — fin de la fase de planificación
  | { type: 'plan_step_update'; stepId: string; status: PlanStepStatus }  // Hito 7
  | { type: 'error';            message: string; fatal: boolean }
  | { type: 'done';             stopReason: 'stop' | 'max_iterations' | 'cancelled' | 'error' }

// Quién vetó una llamada (lo pone quien vetó; nunca se deduce del texto del error)
type ToolBlockSource = 'preflight' | 'read-only' | 'environment' | 'toolset' | 'plan' | 'steering' | 'plugin';

// Hito 7 — Plan & Execute (ver §12.15)
type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped';
interface PlanStep { id: string; title: string; detail?: string; status: PlanStepStatus }
interface Plan { summary: string; steps: PlanStep[] }
```

**Invariantes:**
- Todo `tool_call_start` tiene exactamente un `tool_call_ready` posterior (o un `tool_error` si el parsing falla).
- Todo `tool_call_ready` tiene exactamente un `tool_result` o `tool_error` posterior.
- M26.3. `inspect_document` solo se registra con caja en el asistente de Dot. Procesa una página dentro de la caja y devuelve OCR como texto no confiable. Solo si el modelo declara visión, adjunta un `ToolImage` temporal por el canal de capturas. Los bytes del PNG no forman parte del texto del evento ni del historial.
- M26.2. En un `tool_result` de `send_document`, `document` identifica la copia aprobada. Solo procede del resultado estructurado de la herramienta. El evento no lleva los bytes ni la ruta del anfitrión. Véase [el protocolo, §36](docs/protocol.md#36-descarga-de-documentos-del-asistente-m262).
- El evento `done` es siempre el último evento del generador. Nunca hay eventos después.
- `fatal: true` en `error` significa que el loop se abortó. `fatal: false` es un error recuperado.
- `plan_proposed` se emite como mucho una vez por turno y solo en `mode: 'plan'`; marca el fin de la Fase 1. El siguiente `plan_step_update`/`tool_call_*` solo ocurre tras la aprobación del usuario (resuelta vía `RunOptions.onApprovePlan`).
- Todo `plan_step_update.stepId` referencia un `PlanStep.id` del último `plan_proposed`.

La UI (Ink) y los comandos `chat` / `run` consumen exclusivamente este stream de eventos. Ningún módulo accede al estado interno del agente directamente.

---

### 12.2 — Parsing de tool calls en streaming SSE

El protocolo OpenAI-compatible envía tool calls fragmentadas en chunks SSE. El `ResponseParser` (en `src/providers/openai-compatible.ts`) debe acumularlas y emitir eventos completos.

**Estructura del chunk SSE con tool call:**
```json
{
  "choices": [{
    "delta": {
      "tool_calls": [{
        "index": 0,
        "id": "call_abc123",
        "type": "function",
        "function": {
          "name": "read_file",
          "arguments": "{\"path\": \"/src/"
        }
      }]
    }
  }]
}
```

Los argumentos llegan fragmentados. El parser debe acumularlos en un `StreamBuffer` por `index`:

```typescript
class StreamBuffer {
  private toolBuffers: Map<number, { id: string; name: string; args: string }> = new Map();

  feed(chunk: OpenAIStreamChunk): AgentEvent[] {
    const events: AgentEvent[] = [];
    const delta = chunk.choices[0]?.delta;

    // Texto normal
    if (delta?.content) {
      events.push({ type: 'text_delta', delta: delta.content });
    }

    // Tool call chunks
    for (const tc of delta?.tool_calls ?? []) {
      if (!this.toolBuffers.has(tc.index)) {
        // Primera vez que vemos este índice: emitir start
        this.toolBuffers.set(tc.index, { id: tc.id, name: tc.function.name, args: '' });
        events.push({ type: 'tool_call_start', id: tc.id, name: tc.function.name, input_so_far: '' });
      }
      const buf = this.toolBuffers.get(tc.index)!;
      buf.args += tc.function.arguments ?? '';
      // Actualizar el start event con el input acumulado (para la UI progresiva)
      events.push({ type: 'tool_call_start', id: buf.id, name: buf.name, input_so_far: buf.args });
    }

    // finish_reason: 'tool_calls' → parsear todos los buffers acumulados
    if (chunk.choices[0]?.finish_reason === 'tool_calls') {
      for (const [, buf] of this.toolBuffers) {
        try {
          const input = JSON.parse(buf.args);
          events.push({ type: 'tool_call_ready', id: buf.id, name: buf.name, input });
        } catch {
          events.push({ type: 'tool_error', id: buf.id, name: buf.name,
            error: `Invalid JSON in tool arguments: ${buf.args}`, recoverable: false });
        }
      }
      this.toolBuffers.clear();
    }

    return events;
  }
}
```

**Modelos que envían múltiples tool calls en un turno** (Claude, GPT-4o): el buffer soporta `index` 0..N de forma natural, acumulando en paralelo.

**Razonamiento (Desktop D7).** `delta.reasoning_content` (llama.cpp, vLLM, DeepSeek) o `delta.reasoning` (vLLM reciente, OpenRouter) se emiten como `{ type: 'thinking', text }`, un fragmento por chunk, igual que `text_delta`. Los backends que no lo extraen lo mandan como `<think>…</think>` en `content`: `ThinkTagSplitter` lo separa **solo al principio** de la respuesta (un `<think>` a mitad de texto es contenido del usuario), retiene un tag partido entre chunks y lo suelta al llegar tool calls o `finish_reason`. El razonamiento **nunca** entra en `assistantText` ni en el historial.

---

### 12.3 — Política de errores en el ReAct loop

**Decisión: Inject & Recover con límite de reintentos por tool.**

Cuando una tool falla, el error se inyecta como `tool_result` con el mensaje de error y el agente decide cómo proceder (reintentar, buscar alternativa, abortar). El loop nunca aborta automáticamente por un error de tool, excepto cuando se supera el máximo de iteraciones global.

```typescript
// Configuración en .stratumrc.json
{
  "agent": {
    "maxIterations": 50,        // iteraciones totales del loop
    "maxToolRetries": 3,        // reintentos por tool por sesión (no por llamada)
    "toolErrorFormat": "xml"    // formato del error inyectado
  }
}
```

**Formato del tool_result de error inyectado al LLM:**
```xml
<tool_error>
  <tool>bash</tool>
  <error>Command failed with exit code 1: permission denied</error>
  <suggestion>Consider using sudo or checking file permissions first.</suggestion>
</tool_error>
```

**Comportamiento al agotar `maxToolRetries`:**

El contador de reintentos por tool lo lleva el `ToolDispatcher` (mapa `toolRetries: Map<toolName, number>` por sesión, no por llamada). Cuando una tool alcanza el límite:

1. `ToolDispatcher` elimina la tool del schema que se envía al LLM en las iteraciones siguientes (`ToolRegistry.disableForSession(toolName)`).
2. Se inyecta un `tool_result` final con `recoverable: false` para que el agente conozca el motivo:
```xml
<tool_error>
  <tool>bash</tool>
  <error>Tool 'bash' has been disabled for this session after 3 consecutive failures.</error>
  <suggestion>This tool is no longer available. Consider an alternative approach.</suggestion>
</tool_error>
```
3. El loop **no aborta**: el agente puede seguir usando otras tools o responder al usuario directamente.

> **Hito 16 — reintentos.** El contador es **consecutivo**, como ya decía el mensaje: un éxito lo reinicia. La tool se deshabilita **en el mismo resultado** que alcanza el límite —ese `tool_error` pasa a `recoverable: false` y lo explica—, no al inicio de la llamada siguiente: si no, seguiría en el schema de la próxima iteración. Además, un `ToolResult` de error con `countsAsFailure: false` no lo toca (ni suma ni reinicia): lo usa `exec` para un comando que **se ejecutó** y falló (exit ≠ 0, timeout, truncado, cancelado). Sigue siendo un `tool_error` recuperable —la UI lo pinta en rojo— pero no es un fallo de la tool; antes, tres `grep` sin coincidencias repartidos por la sesión deshabilitaban el shell.

> **Llamadas repetidas (2026-12-25).** Una lectura idéntica (misma tool y argumentos, sin nada que cambie el estado entre medias) se ejecuta como mucho 3 veces por turno; las siguientes reciben un `tool_error` recuperable sin ejecutarse, que no consume reintento. Tras 2 rondas seguidas en las que todo lo pedido se cortó, la petición siguiente va con `toolChoice: 'none'` y el turno acaba con esa respuesta; si el backend lo ignora y vuelve a pedir tools, no se ejecutan y el turno cierra con `warning` `repeated_calls` y `stopReason: 'max_iterations'`. Solo cuentan como lectura las tools que solo observan y las MCP declaradas de solo lectura: repetir una acción, un test o un sondeo con `exec` solo se avisa. La cuenta vuelve a cero al compactar el contexto, al entregar algo de la inbox, al delegar y al preguntar. Vive en `agent/repeat.ts`.

**Errores no recuperables** (fallos del propio sistema, no de la tool):
- Error de red al llamar al LLM → reintento con backoff exponencial (3 intentos, 1s/2s/4s), luego `{ type: 'error', fatal: true }`.
- JSON inválido en argumentos de tool → `tool_error` con `recoverable: false`, el loop sigue pero el agente recibe el error.

> **Endurecimiento del cliente del LLM (post-Hito 17).** El reintento vive en `providers/retry.ts` (`streamWithRetry`) y el cliente clasifica sus fallos con `ProviderError` (`providers/errors.ts`: `kind` `http|network|timeout|stream` + `retryable`). Reglas:
> - **Solo se reintenta antes del primer chunk.** Reiniciar un stream ya entregado duplicaba el texto y pegaba los fragmentos de argumentos de una tool call de dos intentos (JSON corrupto). Un corte a mitad se propaga; el fallback de provider tampoco aplica ahí (ya había emitido).
> - **Solo se reintenta lo transitorio**: red (`ECONNREFUSED`, `ECONNRESET`…, no los timeouts de conexión, que ya esperaron 10–20 s) y status 408/409/425/429/5xx de proxy/servidor. Un 400 (contexto desbordado), 401, 404 falla en el acto: antes esperaba 7 s de backoff y reenviaba el prompt cuatro veces. `Retry-After` sustituye al backoff si cabe en 30 s; si pide más, no se reintenta. La espera atiende a la cancelación.
> - **Timeouts de inactividad** por provider (`timeouts.{headersMs,idleMs}`, default 120 s / 300 s, `0` desactiva): se rearman con cada bloque de bytes (también los keep-alive SSE), así que nunca cortan una respuesta que sigue llegando. El `idleMs` es generoso porque cubre el procesado del prompt antes del primer token (llama.cpp manda las cabeceras al instante y el primer byte cuando termina el prompt: ~14 s para 15k tokens en GPU) y los backends que mandan la tool call entera al final. Un timeout no se reintenta contra el mismo backend, pero sí conmuta de provider.
> - **Errores legibles y seguros**: el cuerpo de un error se lee con tope (64 KB), se reduce al `error.message` del JSON (formatos OpenAI/llama.cpp/Ollama) o a una nota si es HTML, se recorta a 500 caracteres y pasa por el núcleo de redacción. Los errores de red nombran solo el origen de la `baseUrl`, nunca credenciales ni ruta.
> - **Stream**: un evento `{"error": …}` dentro del SSE (llama.cpp, vLLM, LiteLLM a mitad de generación) es un `ProviderError` `stream`, no un turno vacío; un `data:` que no es JSON se descarta con `warning` `stream_chunk_dropped` vía `CompletionRequest.onStreamWarning`.

---

### 12.4 — Compresión de contexto

**Decisión: umbral al 80% del `context_window` del modelo activo, compresión via LLM call.**

El `ContextManager` (parte de `src/agent/harness.ts`) evalúa el tamaño del historial antes de cada iteración.

**Estimación de tokens:** el `ContextManager` usa la siguiente estrategia en cascada:
1. Si la respuesta del provider incluye `usage.prompt_tokens` (la mayoría de APIs OpenAI-compat lo devuelven), ese valor se usa como referencia para la iteración siguiente.
2. Si `usage` no está disponible (primera iteración o provider que no lo reporta), se usa `chars / 3.5` como proxy conservador (español/inglés mezclado).

La status bar muestra el conteo con prefijo `~` mientras se usa el proxy (`~4.2k / 32k`) y sin prefijo cuando hay dato real del provider (`4.2k / 32k`). El `context_window` del modelo se toma de la config del provider.

```typescript
// .stratumrc.json
{
  "providers": {
    "local-ollama": {
      "model": "qwen2.5-coder:32b",
      "contextWindow": 32768        // tokens máximos del modelo
    }
  }
}
```

**Algoritmo de compresión:**
```
1. Estimar tokens actuales: sum(chars) / 3.5
2. Si tokens_estimados > contextWindow * 0.80:
   a. Separar "zona protegida" (ver abajo)
   b. Comprimir el resto con un LLM call:
      prompt: resumen de ≤500 palabras que conserve peticiones, decisiones, ficheros
              leídos o cambiados, comandos y resultados, errores y lo pendiente
      entrada: cada mensaje con sus tool calls (nombre + argumentos) y cada tool
               result recortado (1 500 caracteres; el texto, 4 000), con la tarea
               anclada como contexto; el total, ≤60% de la ventana
      model: el mismo provider activo (o `agent.compressorModel`)
      timeout: `agent.compressionTimeoutMs` (120 s) + la cancelación del turno
   c. Insertar el resumen `<summary>…</summary>` sin romper la alternancia de roles
3. Emitir evento interno de compresión (visible en --debug mode)
```

**Zona protegida (nunca comprimida):**
- System prompt completo
- La **cola**: las últimas N respuestas del assistant (default: 6, configurable `agent.compressionKeepRounds`) con sus tool results, y el `user` que abre la primera si va justo delante. En un chat sin tools cada assistant es una ronda; en un turno agéntico, una iteración
- El **ancla**: si la cola no contiene ningún `user` (un turno agéntico largo), el último `user` anterior a ella —la tarea en curso—, literal

**Dónde va el resumen.** Varias plantillas de chat (Mistral, Gemma ≤3) rechazan dos mensajes seguidos del mismo rol o que el primero tras el system no sea `user`, así que el resumen nunca es un `assistant` suelto:
- Con ancla, la cola empieza por un assistant: el resumen va al principio de su texto (junto a sus `tool_calls`), justo después de la tarea.
- Si la cola empieza por un `user`, el resumen va al principio de ese mensaje.
- Si no, el resumen es un `user` propio tras el system.

Un resumen vacío (o solo espacios, o solo un bloque `<think>`) cuenta como fallo del compresor. Cancelar el turno durante el resumen deja el historial intacto.

**Variante opt-in que reutiliza el prefijo cacheado (`agent.compressionReusePrefix`, por defecto `false`).** En vez del digest, la entrada del resumen es el historial tal cual (el mismo system, las mismas tools con `tool_choice: 'none'` y los mismos mensajes que la última petición del loop) con la instrucción al final, pegada al último `user` si el historial acaba en uno. Solo se usa con el mismo modelo y provider que el loop, si cabe en la ventana con margen para el resumen y si lo que quedaría fuera de la caché (lo añadido desde la última petición) es menor que el digest entero; si no, el digest. Si el backend **rechaza** esa petición (error no reintentable, como un 400 por `tool_choice`, o un resumen vacío), se resume con el digest: es otra petición, no un reintento de la misma. Un fallo de red, un 5xx/429, el timeout o la cancelación siguen el Caso A sin probar el digest. Detalle y medidas en `stratum-cli/docs/prompt-caching.md`.

**Política de fallback cuando la compresión falla o no reduce suficiente:**

```
Caso A — El LLM call de resumen falla (timeout, error de red):
  → No reintentar. Ejecutar el fallback del Caso B directamente.

Caso B — El resumen generado no reduce el contexto por debajo del 80%
         (p.ej. zona protegida + system prompt ya superan el umbral):
  → Truncar duro: eliminar los mensajes más antiguos fuera de la zona protegida
    por unidades (un `user`, o un assistant con sus tool results) hasta bajar
    del 80%, o hasta que no quede historial antiguo que eliminar. Si lo que queda
    tras el system no empieza por `user`, se inserta una nota
    `<context_truncated>` como `user`.
  → Si el resumen falló, el loop emite `warning` `context_summary_failed: <motivo>`:
    truncar en silencio hace que el agente olvide cosas sin explicación.
  → `/compact` (compresión forzada) con el compresor caído y nada que truncar
    devuelve `failed` y no toca el historial.
  → Si tras truncar todo el historial antiguo el contexto sigue sobre el 80%,
    emitir evento { type: 'warning', message: 'context_window_pressure' } y
    continuar — la zona protegida nunca se toca.
  → Registrar el evento en --debug mode indicando cuántas rondas se eliminaron.
```

---

### 12.5 — Tools destructivas en modo `stratum run`

**Decisión: Pausar y pedir confirmación interactiva (selector sí/no) incluso en modo non-interactive.**

`stratum run` no es completamente no-interactivo: puede pausarse para confirmar operaciones destructivas. Esto es más seguro que bloquearlo completamente y más explícito que el flag `--allow-destructive` silencioso.

**Flujo:**
```
stratum run "limpia los logs viejos"
  → Agente decide ejecutar: rm -rf /var/log/app/*.log
  → Sistema detecta patrón destructivo

  ⚠  El agente quiere ejecutar una operación destructiva:
     bash: rm -rf /var/log/app/*.log

  ¿Continuar? (s/N) _
```

**Flags disponibles:**
```bash
stratum run "tarea"                   # Pausa y pregunta en destructivas
stratum run --allow-destructive "task" # Aprueba todas las destructivas sin preguntar
stratum run --deny-destructive "task"  # Bloquea todas las destructivas y las inyecta como error
```

**Patrones destructivos detectados (lista configurable en `.stratumrc.json`):**
```
rm, rmdir, dd, mkfs, format, DROP, DELETE, truncate, shred, wipefs, > (overwrite redirect)
```

> **Endurecimiento — sintaxis de Windows.** En Windows `exec` corre en PowerShell, y esos patrones (nombres POSIX, con mayúsculas y minúsculas distintas) no veían `Remove-Item`, `del` ni `RM`: un borrado se ejecutaba sin confirmación. `windowsDestructiveCommand` (`tools/guards.ts`) lo detecta de forma **intrínseca**, sin depender de `tools.destructivePatterns` (quien la personaliza no debe perderlo sin saberlo): cmdlets destructivos (`Remove-Item`, `Clear-Content`, `Format-Volume`, `Clear-Disk`…) en cualquier parte del comando y alias de borrado (`rm`, `ri`, `del`, `erase`, `rd`, `rmdir`, `format`) en posición de comando, sin distinguir mayúsculas. La capa 1 (hard-deny) gana la regla `ps_remove_recursive_root`: `Remove-Item -Recurse` (o un alias, o `rd /s`) sobre la raíz de una unidad, el home o el directorio actual. `parseInvocation` desenvuelve `cmd /c …`.

**En piped/CI mode** (stdin no es TTY): si no se puede mostrar el prompt, se comporta como `--deny-destructive` automáticamente. El agente recibe el error y puede buscar alternativas.

---

### 12.6 — Persistencia y reanudación de sesiones

**Decisión: Sesión arranca limpia por defecto. `--resume session_id` restaura historial exacto.**

**Almacenamiento de sesiones:**
```
~/.stratum/sessions/
  sess_20260527_143022_abc.json   # historial completo
  sess_20260527_091511_xyz.json
```

**Schema de sesión guardada:**
```json
{
  "id": "sess_20260527_143022_abc",
  "createdAt": "2026-05-27T14:30:22Z",
  "updatedAt": "2026-05-27T15:12:08Z",
  "provider": "local-ollama",
  "model": "qwen2.5-coder:32b",
  "project": "/home/javi/proyectos/mi-repo",
  "messages": [
    { "role": "user", "content": "..." },
    { "role": "assistant", "content": "..." }
  ],
  "toolCallCount": 12,
  "summary": "Sesión de refactoring del módulo de autenticación"
}
```
> **Nota de seguridad:** el campo `provider` guarda solo el nombre del provider (`"local-ollama"`), nunca el `apiKey` ni la `baseUrl`. Los secretos de configuración no se persisten en disco bajo ningún formato.

**Ciclo de vida:**
- Al iniciar `stratum chat`: crea nueva sesión en memoria.
- Al terminar (Ctrl+C, `exit`, `/quit`): guarda automáticamente en `~/.stratum/sessions/`.
- Con `--resume sess_20260527_143022_abc`: carga el historial completo y continúa.

**Comandos de gestión:**
```bash
stratum sessions list              # Lista sesiones guardadas con fecha y resumen
stratum sessions list --last 5     # Últimas 5
stratum sessions resume <id>       # Equivalente a stratum chat --resume <id>
stratum sessions delete <id>       # Elimina una sesión
stratum sessions prune --older 30d # Limpia sesiones de más de 30 días
```

**Auto-generación del resumen:** al guardar, si la sesión tiene más de 5 rondas, se hace un LLM call para generar el campo `summary` (máx 100 chars). Se usa para el listado de sesiones.

**Reanudación de un plan interrumpido (Hito 7):** la sesión puede llevar un campo `planRef` (ruta relativa al fichero de plan en `<projectRoot>/.stratum/plans/`, ver §12.15). Al reanudar:

1. Se carga el fichero de plan referenciado. Si no existe (borrado, otro checkout), se ignora el `planRef` y la sesión continúa como conversación normal.
2. Si el plan tiene `status: 'in_progress'` (quedaron pasos `pending`/`in_progress`), se inyecta un preámbulo de reanudación con el estado de cada paso, instruyendo al agente a:
   - dar por buenos los pasos `done`,
   - **verificar** el paso que quedó `in_progress` (releer archivos/estado real) antes de marcarlo `done` — pudo aplicarse a medias,
   - continuar desde el primer paso no terminado.
3. Si el plan ya está completo (`done`), no se inyecta nada; el `planRef` solo sirve como historial.

A diferencia del guardado de sesión (que ocurre al cierre limpio), el fichero de plan se escribe de forma **incremental** en cada cambio de estado de paso (§12.15), de modo que la reanudación funciona incluso tras un cuelgue duro donde el guardado de sesión nunca llegó a ejecutarse.

---

### 12.7 — Detección y persistencia de decisiones importantes

**Decisión: `store_decision` como tool interna que el agente invoca él mismo.**

El agente tiene disponible en todo momento la tool `store_decision`. El system prompt le indica cuándo usarla. No hay LLM call extra ni clasificador externo. El costo es cero si el agente decide que no hubo decisión relevante.

**Tool definition:**
```typescript
{
  name: 'store_decision',
  description: `Persiste una decisión importante tomada durante esta sesión en la memoria a largo plazo.
Úsala cuando: (1) elijas entre alternativas técnicas significativas, (2) definas convenciones del proyecto,
(3) resuelvas un bug no trivial, (4) el usuario te dé una preferencia explícita que debas recordar.
NO la uses para acciones rutinarias o pasos intermedios.`,
  schema: z.object({
    title:   z.string().max(100).describe('Título breve de la decisión'),
    content: z.string().describe('Explicación detallada: contexto, alternativas consideradas, razón de la elección'),
    type:    z.enum(['architectural', 'tooling', 'convention', 'bug_fix', 'security', 'user_preference']),
    tags:    z.array(z.string()).max(5).describe('Tags para búsqueda semántica'),
    importance: z.enum(['low', 'medium', 'high']),
  }),
  destructive: false,
  serialized: true,   // escribe en decisions.json + sqlite-vec; nunca en paralelo consigo misma
  execute: async (params) => decisionStore.save(params)
}
```

**Instrucción en system prompt:**
```
Tienes acceso a la tool store_decision. Úsala proactivamente cuando tomes decisiones técnicas 
significativas o cuando el usuario exprese preferencias que deban persistir entre sesiones. 
Piensa en ello como escribir en tu cuaderno de notas a largo plazo.
```

---

### 12.8 — Ciclo de vida de los MCP servers

**Política: inicio eager al arrancar el proceso, reconexión automática con backoff.**

```
Al iniciar stratum:
  1. Leer lista de MCP servers en .stratumrc.json
  2. Lanzar cada server (spawn proceso hijo o conectar vía HTTP/stdio)
  3. Descubrir tools disponibles (tools/list)
  4. Registrar tools en ToolRegistry con prefijo del server: "filesystem/read_file"
  5. Si un server falla al iniciar: warning en UI, no abortar el arranque

Durante la sesión:
  - Heartbeat cada 30s (configurable, mcp.heartbeatInterval)
  - Si heartbeat falla: marcar tools del server como unavailable
  - Reconexión: backoff exponencial 2s → 4s → 8s (máx 3 intentos)
  - Si no reconecta: las tools quedan disabled, el agente recibe error descriptivo al intentar usarlas

Al terminar stratum:
  - Shutdown graceful: SIGTERM a cada proceso hijo, esperar 2s, SIGKILL si no responde
```

**Comportamiento cuando una tool MCP no está disponible:**
```xml
<tool_error>
  <tool>filesystem/read_file</tool>
  <error>MCP server 'filesystem' is currently unavailable (reconnecting...)</error>
  <suggestion>Try again in a few seconds or use the built-in read_file tool instead.</suggestion>
</tool_error>
```

> **Endurecimiento del runtime (post-Hito 17).** Reglas que no deben revertirse:
> - **Nombres**: `mcp__<server>__<tool>` (`bridge.ts`, `mcpToolName`). Un segmento que la sanitización altera, o vacío, lleva `_<sha1-6>` del original (así `a.b` y `a_b` no colisionan y el nombre no depende de qué otras tools haya). Pasado de **64 caracteres** —el límite de las APIs OpenAI-compatible, que rechazan la petición entera, no solo esa tool— se recorta con un hash del par original. Si el nombre registrado no es legible, la descripción añade `(MCP tool "server/tool")`. El `McpManager` recuerda qué nombres registró cada cliente y **nunca pisa** uno ajeno (otro server o una built-in) ni uno repetido en el mismo catálogo: lo omite con aviso.
> - **Catálogo**: `tools/list` se pagina con `nextCursor` (tope 50 páginas). `tools/list_changed` (si el server anuncia `tools.listChanged`) relee el catálogo y sincroniza el registro: las tools nuevas se registran y las que desaparecieron se retiran; lo mismo tras cada reconexión.
> - **Timeout**: `toolTimeout` por server (120 s) es el `ToolDefinition.timeout` —antes mandaba el default de 30 s del dispatcher— y el del SDK va 5 s por encima, para que corte el dispatcher y el SDK notifique la cancelación al server.
> - **Caída**: el cierre inesperado del transport dispara la reconexión con backoff (antes el cliente quedaba en `reconnecting` para siempre, porque el heartbeat solo sondea los conectados). Una llamada en vuelo recibe un error que avisa de que la acción **pudo hacerse**. El ping del heartbeat tiene timeout propio (≤10 s) y no se solapa; un ping fallido relanza el server.
> - **Ciclo de vida**: cada `connect()` es una *generación* (proceso + `Client` nuevos). `close()` la invalida, así que un connect en vuelo mata su propio proceso; cualquier fallo de `connect()` deja `disconnected` y ningún hijo vivo. `shutdownAll()` aborta las esperas del backoff (timers `unref`) y ninguna reconexión relanza un server después; `connectAll`/`startBackground` reabren. Una sola reconexión por cliente a la vez. `/mcp reload` es `McpManager.reload()`.
> - **Resultado**: `flattenContent` incluye el texto de un recurso embebido (`resource.text`, antes se leía `block.uri` y salía `[resource: unknown]`), describe binarios con su tamaño sin volcarlos, entiende `resource_link`/`audio`, recurre a `structuredContent` sin bloques y tolera un `content` mal formado. Un server no conectado es `countsAsFailure: false`.

#### 12.8.1 — Carpeta gestionada de servers y arranque no bloqueante

**Problema.** Lanzar cada server con `npx -y <pkg>` revalida el paquete contra el registro npm en **cada** arranque del CLI (resolución de versión, incluso con el paquete ya cacheado), y con la conexión eager esto se paga por cada server al abrir `chat`. El resultado es un retardo perceptible en el arranque. Ninguna CLI de referencia (Claude Code, Codex, Copilot CLI) auto-instala los servers: todas hacen `spawn` del comando configurado, por lo que el coste de `npx` recae en el usuario. La solución estándar es **delegar la instalación al gestor de paquetes una sola vez y arrancar un binario ya resuelto**.

**Decisión (opción 2): carpeta gestionada `~/.stratum/mcp/`.** Replica el patrón del modelo ONNX (§12.10, cache en `~/.stratum/models/`). Un server puede declarar el campo `package` en lugar de (o además de) `command`/`args`:

```jsonc
{
  "name": "filesystem",
  "package": "@modelcontextprotocol/server-filesystem@2025.8.21",
  "args": ["/home/user/projects"]
}
```

Flujo de resolución (`tools/mcp/installer.ts`):

```
resolveServerCommand(serverCfg):
  1. Sin `package`  → devolver { command, args, env } tal cual (comportamiento previo, sin cambios)
  2. Con `package`:
     a. ensureInstallDir(installDir)             # crea ~/.stratum/mcp/ si no existe (recursivo)
     b. si NO está instalado en <installDir>/<server>/:
          - autoInstall=true  → npm install <package> --prefix <installDir>/<server>
          - autoInstall=false → error "ejecuta: stratum mcp install <server>"
     c. resolver el entry-point leyendo `bin`/`main` del package.json instalado
     d. devolver { command: 'node', args: [<entry>, ...serverCfg.args], env }
```

Cada server se instala en su **subdirectorio aislado** (`<installDir>/<server>/`, con un `package.json` mínimo `private:true` para que npm no escale a directorios padre), de modo que las versiones de distintos servers no colisionan. El nombre del subdirectorio se sanitiza con `sanitizeSegment`. Arranques posteriores no tocan la red ni invocan `npx`: lanzan `node <entry>` directamente, lo que además evita el problema de ejecución de shims `.cmd` en Windows.

La carpeta gestionada **se crea automáticamente** (`mkdirSync(..., { recursive: true })`) la primera vez que se resuelve un server con `package` o al ejecutar `stratum mcp install`.

**Instalación transaccional (endurecimiento posterior a 0.6.0).** «Instalado» ya no es «existe `node_modules/<pkg>/package.json`» —un `npm install` cortado a mitad deja el paquete extraído sin sus dependencias y el server fallaba en cada arranque sin repararse nunca—, sino:

- `npm install` corre en `<installDir>/.staging-<server>-<pid>-<rand>/`, propia de cada proceso. Al terminar se resuelve y comprueba el entry, se escribe el **marcador** `.stratum-install.json` (`{ schemaVersion: 1, server, package, entry, installedAt }`, entry relativo) **lo último**, y la carpeta se renombra a `<server>/`. Si ya existía, se aparta a `.trash-…` antes y se restaura si el segundo rename falla; si no se puede apartar (Windows con el server en uso), la instalación anterior queda intacta y se avisa.
- Cuenta como instalado solo un marcador válido, del mismo `server` (dos nombres que se sanitizan igual → error de colisión, no reinstalaciones alternas), con el mismo `package` que la config (cambiar la versión reinstala) y cuyo entry existe dentro de la carpeta. Una instalación **legacy** (sin marcador) se reinstala; si no se puede (sin red o `autoInstall: false`), se usa tal cual con un aviso.
- Dos procesos que instalan a la vez no comparten carpeta: gana el primer rename y el otro descarta la suya (salvo `--force`). En un proceso, las instalaciones del mismo server se unen en una promesa.
- `npm install` tiene timeout (5 min) y, tras un fallo de auto-instalación, no se relanza durante 60 s: la reconexión con backoff no puede convertirse en un bucle de `npm install`. Los restos de staging/papelera de más de una hora se barren al instalar.
- Limitación: un paquete cuyo `postinstall` grabe rutas absolutas a su propia carpeta verá la de staging. No se conoce ninguno entre los servers MCP habituales.

**Comando:** `stratum mcp install [server] [--force]` instala todos los servers con `package` (o uno concreto) en la carpeta gestionada; idempotente, salta los ya instalados salvo `--force`; los desactualizados, incompletos o legacy se reinstalan sin necesidad de `--force`.

**Decisión (opción 3): arranque no bloqueante + `startupTimeout`.** Dos mecanismos independientes:

- **`mcp.startup`** (`'lazy'` por defecto · `'eager'`). En `chat`, `lazy` conecta los servers en **background** (`McpManager.startBackground`) y registra sus tools a medida que cada uno queda listo, sin bloquear el arranque de la UI; `eager` espera a `connectAll()` antes de mostrar el prompt (tools garantizadas en el primer turno, a costa del retardo). `stratum run` (one-shot) **siempre** espera a `connectAll()`, ya que el agente puede necesitar las tools de inmediato.
- **`startupTimeout`** (por server, 15 000 ms por defecto). `connect()` corre contra un timeout; si vence, se aborta y se mata el proceso hijo, marcando el server como `disconnected` con un warning. Un server lento o colgado nunca bloquea el proceso más allá de su `startupTimeout`. Equivale al `startup_timeout_sec` de Codex.

**Campos de config añadidos (`config/schema.ts`):**

| Campo | Ámbito | Default | Rol |
|---|---|---|---|
| `mcp.startup` | global | `'lazy'` | `'lazy'` (background en `chat`) / `'eager'` (bloqueante) |
| `mcp.installDir` | global | `'~/.stratum/mcp'` | Carpeta gestionada; auto-creada |
| `mcp.autoInstall` | global | `true` | Instalar al primer arranque si falta |
| `package` | por server | — | Paquete npm a instalar (recomendado pinear versión) |
| `startupTimeout` | por server | `15000` | ms antes de abortar el arranque del server |

`command`/`args`/`env` siguen soportados sin cambios para servers sin `package` (binarios locales, scripts propios, servers ya instalados globalmente).

---

### 12.9 — Paralelismo de tool calls

**Decisión: ejecución paralela con `Promise.allSettled`, habilitada por defecto.**

Cuando el LLM emite múltiples tool calls en un turno (posible en Claude y GPT-4o), el `ToolDispatcher` las ejecuta en paralelo:

```typescript
async function dispatchToolCalls(calls: ToolCallReady[]): Promise<ToolResult[]> {
  if (calls.length === 1) {
    return [await dispatchSingle(calls[0])];
  }

  // Ejecución paralela
  const results = await Promise.allSettled(calls.map(dispatchSingle));

  return results.map((r, i) =>
    r.status === 'fulfilled'
      ? r.value
      : { id: calls[i].id, name: calls[i].name, error: r.reason.message, recoverable: true }
  );
}
```

**Consideraciones de seguridad en paralelo:**
- Tools marcadas como `serialized: true` en su definición se ejecutan siempre de forma secuencial, incluso si el modelo las emite juntas. Por defecto: `bash` es `serialized: true`, las tools de filesystem son paralelas.
- Las confirmaciones destructivas se resuelven secuencialmente (no se muestran dos prompts a la vez).

**Orden de resultados:** los `tool_result` se envían al LLM en el mismo orden en que el modelo los emitió, independientemente del orden de finalización.
---

### 12.10 — Carga del modelo ONNX (`@xenova/transformers`)

**Decisión: lazy load en primer uso, con warm-up opcional en config.**

El modelo ONNX (`all-MiniLM-L6-v2`, ~23MB) se descarga en `~/.stratum/models/` en el primer uso y se cachea localmente. Las descargas posteriores son instantáneas.

**Estrategia de carga:**
```typescript
class EmbeddingService {
  private pipeline: Pipeline | null = null;
  private loadPromise: Promise<Pipeline> | null = null;

  async embed(text: string): Promise<Float32Array> {
    if (!this.pipeline) {
      // Lazy load: solo cuando se necesita por primera vez
      if (!this.loadPromise) {
        this.loadPromise = pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
          cache_dir: path.join(os.homedir(), '.stratum', 'models'),
        });
      }
      this.pipeline = await this.loadPromise;
    }
    return this.pipeline(text, { pooling: 'mean', normalize: true }).then(r => r.data);
  }
}
```

**Warm-up configurable:**
```json
{
  "memory": {
    "embeddingWarmup": true    // precarga ONNX al arrancar el proceso
  }
}
```

Con `embeddingWarmup: true`, el modelo se carga en background durante el splash de arranque. La UI muestra un indicador discreto "Cargando modelos de memoria..." que desaparece cuando termina (3-10s en el primer arranque, <1s desde caché).

**Primera ejecución (descarga del modelo):**
```
stratum chat
  ⟳ Descargando modelo de embeddings (23 MB)... [████████░░] 82%
  ✓ Modelo listo — ~/.stratum/models/all-MiniLM-L6-v2
```

---

### 12.11 — Distribución e instalación

**Decisión: `npm install -g stratum-cli` como canal principal.**

**Resolución de rutas en instalación global:**
- `~/.stratum/` para datos del usuario (sesiones, memoria, modelos ONNX)
- La config del proyecto (`.stratumrc.json`) se busca en el directorio de trabajo actual subiendo hasta la raíz, igual que hace Git con `.git/`

**package.json relevante:**
```json
{
  "name": "stratum-cli",
  "bin": {
    "stratum": "./dist/index.js"
  },
  "files": ["dist/", "STRATUM.md.template"],
  "engines": {
    "node": ">=22.0.0"
  }
}
```

**Canales de distribución:**
```bash
# Producción — canal estable
npm install -g stratum-cli

# Producción — canal beta (pre-releases)
npm install -g stratum-cli@beta

# Desarrollo local (link simbólico)
npm run build && npm link

# Prueba sin instalar
npx stratum-cli@latest chat
npx stratum-cli@beta chat
```

**Inicialización en nuevo proyecto:**
```bash
stratum init        # Crea .stratumrc.json + STRATUM.md con plantillas en el directorio actual
```

---

**Estrategia de versionado (semver + canal beta):**

Stratum sigue semver estricto con dos canales npm:

| Canal npm | Patrón de versión | Cuándo se publica |
|---|---|---|
| `latest` | `X.Y.Z` | Release estable desde rama `main` |
| `beta` | `X.Y.Z-beta.N` | Pre-release desde rama `beta` o commit candidato |

Reglas:
- `MAJOR` — cambios breaking en API de tools, schema de config o formato de eventos `AgentEvent`
- `MINOR` — nuevas features compatibles hacia atrás (nuevas tools, nuevos comandos, nuevo provider)
- `PATCH` — bugfixes y mejoras de rendimiento sin cambios de API

El campo `"version"` en `package.json` es la fuente de verdad. Nunca editar la versión a mano: se gestiona mediante tags Git (ver pipeline más abajo).

---

**Pipeline de release (GitHub Actions):**

El workflow `.github/workflows/release.yml` se dispara únicamente cuando se hace push de un tag con el patrón `v*.*.*` o `v*.*.*-beta.*`:

```
Push tag vX.Y.Z  ──►  CI: build + test + lint
                           │
                           ▼ (solo si pasan todos)
                       npm publish --tag latest
                       gh release create vX.Y.Z (con changelog)

Push tag vX.Y.Z-beta.N  ──►  CI: build + test + lint
                                  │
                                  ▼
                              npm publish --tag beta
```

Pasos del job de release:
1. `npm ci` — instala dependencias exactas del lockfile
2. `npm run build` — compila con tsup (ESM + CJS)
3. `npm test -- --run` — ejecuta todos los tests sin modo watch
4. `npm run lint` — verifica formato
5. `npm publish --access public [--tag beta]` — publica en npm con el tag correcto
6. `gh release create` — crea GitHub Release con tag y CHANGELOG generado desde commits convencionales

**Protecciones:**
- El job de publish requiere el secret `NPM_TOKEN` configurado en el repositorio.
- Los tags solo los crea el maintainer localmente y los pushea; no hay auto-tagging desde CI.
- `npm publish` falla si la versión del `package.json` no coincide con el tag del push (validación explícita al inicio del job).

**Flujo de trabajo del maintainer para publicar:**
```bash
# Release estable
npm version minor -m "chore: release v%s"   # actualiza package.json + crea commit + tag
git push && git push --tags                  # dispara el workflow

# Pre-release beta
npm version prerelease --preid=beta -m "chore: release v%s"
git push && git push --tags
```

---

**Notificación de updates al usuario:**

Al arrancar cualquier comando (`chat`, `run`, `memory`, etc.), Stratum comprueba silenciosamente en background si existe una versión más reciente en el registro npm. La comprobación:
- Se ejecuta con un timeout de **2 segundos**; si no responde, se ignora silenciosamente.
- El resultado se **cachea en `~/.stratum/update-check.json`** con un TTL de **24 horas** para no spamear el registro npm en cada invocación.
- La notificación se muestra **al final** de la sesión (nunca al inicio, para no bloquear el arranque).

**Formato de la notificación** (solo se muestra si hay versión más nueva):
```
╭─────────────────────────────────────────────────╮
│  Nueva versión disponible: 1.2.0 → 1.3.0        │
│  Ejecuta: npm install -g stratum-cli             │
╰─────────────────────────────────────────────────╯
```

Si la versión instalada es una beta y hay una nueva beta, también se notifica indicando el canal:
```
│  Nueva versión beta disponible: 1.3.0-beta.1 → 1.3.0-beta.2  │
│  Ejecuta: npm install -g stratum-cli@beta                      │
```

**Implementación** (`src/utils/update-check.ts`):
```typescript
interface UpdateCache {
  checkedAt: string;      // ISO timestamp
  latestVersion: string;  // versión en npm
  latestBeta: string;     // versión beta en npm
}

// Se llama desde cli/index.ts justo después de parsear el comando,
// sin await — fire-and-forget con AbortSignal(timeout: 2000)
export async function checkForUpdate(): Promise<string | null>
// Devuelve el mensaje de notificación a mostrar al final, o null si no hay update o falló.
```

**La comprobación se puede deshabilitar** con la variable de entorno `STRATUM_NO_UPDATE_CHECK=1` o el campo `"updateCheck": false` en `.stratumrc.json`.

---

### 12.12 — Cancelación con Ctrl+C (señales del proceso)

**Decisión: shutdown graceful con cleanup definido por etapa.**

El `ReactLoop` registra un `AbortController` por sesión. El handler de `SIGINT` activa el abort y espera el cleanup.

```typescript
// En cli/commands/chat.ts
const controller = new AbortController();

process.on('SIGINT', async () => {
  console.log('\n⏸  Cancelando...');
  controller.abort();
});

// El ReactLoop recibe el signal
for await (const event of agent.run(input, { signal: controller.signal })) {
  // render events...
}
```

**Comportamiento por etapa al recibir Ctrl+C:**

| Etapa | Comportamiento |
|---|---|
| LLM streaming | Cancela el fetch (AbortSignal). El chunk parcial se descarta. |
| Tool en ejecución | La tool recibe el signal. `bash` hace SIGTERM al proceso hijo (SIGKILL tras 2s). Tools de filesystem terminan la operación actual antes de salir. |
| Confirmación pendiente | Respuesta automática "No" y loop termina. |
| Entre iteraciones | Loop termina limpiamente en el siguiente checkpoint. |

**Cleanup al terminar (Ctrl+C o exit normal):**
1. Cerrar MCP servers (SIGTERM → SIGKILL fallback)
2. Guardar sesión en `~/.stratum/sessions/` (si hay historial)
3. Escribir decisiones pendientes al JSON store
4. Emitir `{ type: 'done', stopReason: 'cancelled' }` al stream

**Segundo Ctrl+C:** si el usuario presiona Ctrl+C por segunda vez durante el cleanup, se hace `process.exit(1)` inmediato sin más espera.

> **Hito 16 — cancelación estructurada de `exec`.** Los backends de `exec` gestionan su propia cancelación: al abortar el signal envían SIGTERM (al grupo de procesos en POSIX) y SIGKILL a los 2 s —en Windows, `taskkill /T /F` sobre el árbol entero, porque ningún proceso de consola atiende un SIGTERM y matar solo `pwsh.exe` dejaba vivos a sus hijos—, y **resuelven** con `status: "cancelled"` y la salida capturada, en un tiempo acotado. La tool declara `structuredCancellation: true`, y el `ToolDispatcher` no compite con el abort: solo impone una red de seguridad de 5 s. `closeExecRuntime()` (cierre del pool SSH + flush de la auditoría) sustituye a `closeSshPool()` en el teardown de `chat`/`run`.

> **Endurecimiento — invariantes del turno cancelado.** (1) Tras el abort, el `ToolDispatcher` no pregunta ni **lanza** ninguna llamada más: las que no empezaron devuelven `Cancelled by the user before it ran.` (`countsAsFailure: false`), y una tool cancelada en curso tampoco cuenta para deshabilitarla. (2) Todo gate que espera al usuario (confirmación, `question`, aprobación de plan) se resuelve con `untilAborted` (`agent/concurrency.ts`) a `deny`/`null`/`reject` en cuanto se aborta, aunque la UI no resuelva su promesa. (3) Cancelado durante las tools, el loop no abre ningún gate más y responde a las tool calls de control pendientes. (4) El historial queda siempre aceptable para el provider: `StratumAgent.run` cierra en un `finally` las tool calls sin respuesta (`closeDanglingToolCalls`) y `pushUserInput` funde una petición nueva con un `user` que se quedó sin respuesta en vez de dejar dos seguidos (`agent/cancel.ts`). (5) En `run`/`init`, `askLine` (`cli/readline-prompt.ts`) evita que un Ctrl+C con `rl.question` abierto deje la promesa colgada —la API de callback cierra el readline sin llamar al callback y, en modo raw, el `SIGINT` no llega al proceso— y lo reenvía como `SIGINT`. (6) En el chat, Ctrl+C en un gate responde «no» **y** cancela el turno; `Esc` solo responde «no».
---

### 12.13 — Comando `/init` y `stratum init`

**Decisión (revisada 2026-06-11): comando-plantilla estilo opencode — el agente general explora libremente y escribe `STRATUM.md` directamente. Sin pipeline especial.**

Este comando es el equivalente Stratum del `CLAUDE.md` auto-generado de Claude Code: permite que el agente conozca el proyecto desde el primer mensaje, sin que el usuario tenga que escribir nada manualmente.

> **Nota histórica:** el diseño original (scan determinista + plantilla de 5 secciones fijas + clase `InitAgent` + merge interactivo por sección) se descartó tras comparar resultados con el `/init` de opencode sobre el mismo modelo local. La calidad emerge del stack completo (system prompt, diseño de tools, loop sin recortes), no de un pipeline dedicado. Ver `stratum-init-fix-reporte.md` y `opencode-init-implementacion.md` en la raíz del repo.

---

#### Puntos de entrada

El comportamiento es idéntico en ambos contextos:

| Contexto | Invocación | Descripción |
|---|---|---|
| CLI (onboarding inicial) | `stratum init` | Se ejecuta antes de entrar al chat. Genera `STRATUM.md` y termina el proceso. Sin UI Ink. Salida plain text al stdout. |
| Chat en curso | `/init` | Se ejecuta dentro de una sesión activa. El agente muestra el progreso en el área de conversación. Al terminar, el `STRATUM.md` generado se carga en el system prompt de la iteración siguiente. |

---

#### Mecánica (comando-plantilla)

`INITIALIZE_PROMPT` (en `src/agent/initialize-prompt.ts`, adaptación del `initialize.txt` de opencode) se inyecta como **mensaje de usuario normal** del `StratumAgent`, con dos sustituciones que deben hacerse con `replaceAll` (el placeholder `${path}` aparece varias veces):

```ts
const prompt = INITIALIZE_PROMPT
  .replaceAll('${path}', cwd)
  .replaceAll('$ARGUMENTS', focus?.trim() || '(none)');
```

A partir de ahí corre el loop ReAct estándar con todas las tools registradas (`read_file`, `write_file`, `glob`, `list_directory`, `grep`, `bash`). No hay código específico de generación: el propio prompt instruye la estrategia de investigación (README → manifests → configs de build/test/lint → CI → archivos de instrucciones existentes), el criterio editorial ("¿lo perdería un agente sin esta información?") y la escritura final con `write_file`.

**Invariantes del run de init:**

1. **Compresión conservadora** — ambos puntos de entrada pasan `compressionMode: 'conservative'` a `agent.run()`: umbral de compresión ≥0.92 y doble de `compressionKeepRounds`. El valor del init está en el contexto acumulado durante la exploración; si aun así se comprime, se emite un `warning` visible sugiriendo configurar el `contextWindow` real del servidor.
2. **Detección de escritura real** — se rastrean los `tool_call_ready` de `write_file` cuyo `path` contiene `STRATUM.md` y se confirma con su `tool_result`. El mensaje de éxito solo se muestra si hubo escritura confirmada.
3. **Auto-retry para modelos pequeños** — si el run termina sin escritura confirmada, se reinyecta una única vez una instrucción directa ("call the write_file tool NOW... Do not reply with text only"). Si tras el retry sigue sin escribirse: el chat muestra el texto final del agente; el comando CLI sale con código 1.
4. **Update in-place** — si `STRATUM.md` ya existe, no hay lógica especial de merge: el prompt instruye leerlo primero y mejorarlo conservando lo verificado y eliminando lo obsoleto.

---

#### Implementación

```
src/agent/initialize-prompt.ts   ← INITIALIZE_PROMPT (plantilla, en inglés)
src/cli/commands/init.ts         ← comando `stratum init` (sin Ink, output plain text)
src/cli/ui/App.tsx (runInit)     ← comando de sesión `/init` (progreso vía INIT_PROGRESS)
```

En `/init` (chat), los `text_delta` no se renderizan durante la exploración para evitar el parpadeo de Ink; la UI muestra `[N] <tool>...` / `[N] <tool> OK` por cada tool call. En `stratum init` (CLI) el texto del agente sí se emite a stdout y cada tool a stderr con su duración. Tras una escritura exitosa en chat, `agent.reloadMemory()` recarga el `STRATUM.md` en el system prompt de la sesión en curso.


### 12.14 — SSH Nativo

**Decisión: `ssh2` como cliente SSH puro Node.js. Pool de conexiones persistentes. Tools registradas en `ToolRegistry` como cualquier otra.**

Stratum no invoca el binario `ssh` del sistema. Todo el protocolo SSH corre dentro del proceso Node.js, garantizando portabilidad (Windows, Linux, macOS) y control total sobre el ciclo de vida de las conexiones.

> **Desviaciones de esta spec en la implementación del Hito 9** (cerrado 2026-08-26):
>
> 1. **`keychain:` no está implementado.** `keytar` es una dependencia nativa sin mantenimiento activo y su coste de instalación no compensa. El resolvedor de secretos (`inventory.ts`) soporta `env:<VAR>`, el valor literal y el fallback `STRATUM_SSH_<ALIAS>_SECRET`; un `keychain:` en la config devuelve un error que explica la alternativa en vez de fallar en silencio.
> 2. **`ssh_exec` usa `isDestructive()`, no `destructive: true`.** El snippet de abajo escribe `destructive: true` pero describe "confirmar *si detecta* patrones peligrosos"; en el `ToolRegistry` real, `destructive: true` significa confirmar SIEMPRE. La traducción fiel al dispatcher existente es el predicado dinámico `isDestructive(params, ctx)`, que confirma cuando el host lleva `confirmAll` o cuando el comando encaja con `tools.destructivePatterns` (reutilizando `commandIsDestructive` de `tools/shell/bash.ts`).
> 3. **El gate TOFU reutiliza `ToolContext.confirmDestructive`** en vez de un canal propio. Ese callback ya está cableado a `<DestructiveConfirm>` en el chat Ink, a readline en `stratum run` y a deny automático sin TTY, así que el comportamiento correcto en CI sale gratis. `allow-all` (`!`) se interpreta como "aprobar **este** host": confiar en un fingerprint nunca se extiende al siguiente.
> 4. **`ssh2` va en `external` de `tsup`**: resuelve su binding nativo opcional con requires dinámicos y bundlearlo rompe esa resolución. Además, el detector de exports CJS de Node reconoce `Client` como named export pero no `Server` ni `utils` — el código de producción solo usa `Client`.
>
> 5. **Hito 16: `ssh_exec` se retiró sin alias.** La ejecución remota es la tool `exec` con `target: "ssh:<alias>"` (§12.17); su lógica vive en `tools/exec/backends/ssh.ts`. Cambios de contrato respecto a lo de abajo: el resultado es `<exec_result target status exitCode duration requestedCwd maxBytes>` en vez de `<ssh_result>`; un exit ≠ 0, un timeout o un truncado son `tool_error` recuperables (§12.3); sin `stdin` se envía EOF inmediato también con PTY; `pty` + `stdin` se rechaza en preflight; y la auditoría es universal (`tools/exec/audit.ts` → `~/.stratum/logs/exec-audit.jsonl`, con `target` y `status`), con `ssh.auditLog` como alias obsoleto que el loader migra.

---

#### Tools disponibles

```typescript
// ssh_exec — ejecución remota
{
  name: 'ssh_exec',
  description: `Ejecuta un comando en un host remoto del inventario SSH.
Usa el alias definido en .stratumrc.json → ssh.hosts.<alias>.
AVISO: la detección de patrones destructivos es orientativa, no un control de seguridad real.
Para hosts de producción, usa confirmAll: true en la config del host.`,
  schema: z.object({
    host:     z.string().describe('Alias del host en el inventario SSH'),
    command:  z.string().describe('Comando a ejecutar en el host remoto'),
    cwd:      z.string().optional().describe('Directorio de trabajo remoto'),
    pty:      z.boolean().optional().describe(
      'Allocate pseudo-terminal. Necesario para sudo con password, apt/dnf interactivo, ' +
      'cualquier comando que requiera TTY. Default: false. ' +
      'Con PTY activo, stdout y stderr se mezclan y el exit code puede no ser fiable.'
    ),
    stdin:    z.string().optional().describe(
      'Texto a enviar al stdin del comando (sin PTY). Útil para "sudo -S", ' +
      'respuestas a prompts predecibles. No usar para interacción real — usar pty: true.'
    ),
    timeout:  z.number().optional().describe('Timeout del comando en ms (default: 30000). Al expirar, el proceso remoto recibe SIGKILL.'),
    maxBytes: z.number().optional().describe('Límite de stdout+stderr en bytes (default: 262144 = 256 KB). El output se trunca si supera este límite.'),
  }),
  destructive: true,   // pide confirmación si detecta patrones peligrosos (red de seguridad blanda — ver nota)
  serialized: false,   // ejecución paralela permitida en hosts distintos
  execute: async (params, ctx) => sshPool.exec(params),
}

// ssh_upload — subir fichero
{
  name: 'ssh_upload',
  description: 'Sube un archivo local a un host remoto vía SFTP.',
  schema: z.object({
    host:       z.string().describe('Alias del host'),
    localPath:  z.string().describe('Ruta local del archivo a subir'),
    remotePath: z.string().describe('Ruta de destino en el host remoto'),
  }),
  destructive: false,
  serialized: false,
  execute: async (params) => sshPool.sftp.upload(params),
}

// ssh_download — descargar fichero
{
  name: 'ssh_download',
  description: 'Descarga un archivo de un host remoto vía SFTP.',
  schema: z.object({
    host:       z.string().describe('Alias del host'),
    remotePath: z.string().describe('Ruta remota del archivo a descargar'),
    localPath:  z.string().describe('Ruta local de destino'),
  }),
  destructive: false,
  serialized: false,
  execute: async (params) => sshPool.sftp.download(params),
}
```

---

#### Schema de inventario SSH (`.stratumrc.json`)

```typescript
// src/config/schema.ts (extensión del schema Zod existente)

const SSHHostSchema = z.object({
  host:           z.string(),
  port:           z.number().default(22),
  user:           z.string(),

  // Auth — al menos uno requerido
  privateKey:     z.string().optional(),    // ruta expandida con ~ al archivo de clave
  passphrase:     z.string().optional(),    // passphrase de la clave privada;
                                            // prefijo "keychain:<alias>" para leer del SO
  useAgent:       z.boolean().optional(),   // usar ssh-agent del sistema para autenticar
                                            // (distinto de agentForwarding, ver §Auth)
  password:       z.string().optional(),    // prefijo "keychain:<alias>" o "env:<VAR>"

  // Topología
  jumpHost:       z.string().optional(),    // alias de otro host como bastión

  // Verificación de host key — ver §Host Key
  hostKeyPolicy:  z.enum(['tofu', 'strict', 'insecure']).default('tofu'),
  hostKeyHash:    z.string().optional(),    // SHA-256 hex pinneado (solo con 'strict')

  // Seguridad operacional
  confirmAll:     z.boolean().default(false), // requerir confirmación en TODOS los comandos

  // Timeouts
  connectTimeout: z.number().default(10000),  // ms para establecer la conexión SSH
  commandTimeout: z.number().default(30000),  // ms por defecto para comandos (override por call)

  // Salida
  maxBytes:       z.number().default(262144), // bytes por defecto para outputs (override por call)
});

const SSHConfigSchema = z.object({
  hosts:    z.record(z.string(), SSHHostSchema).default({}),
  auditLog: z.union([z.boolean(), z.string()]).default(true),
           // true → ~/.stratum/logs/ssh-audit.jsonl
           // string → ruta personalizada
           // false → deshabilitado
});
```

Si no hay sección `ssh` en la config, las tools SSH no se registran en el `ToolRegistry` y el LLM no las ve.

---

#### `SSHConnectionPool` (`src/tools/ssh/pool.ts`)

```typescript
class SSHConnectionPool {
  // Conexiones activas ya establecidas
  private connections:  Map<string, ssh2.Client> = new Map();
  // Promesas en vuelo: evita la carrera en getConnection() con serialized: false
  private inflight:     Map<string, Promise<ssh2.Client>> = new Map();

  // Obtiene una conexión activa, reutiliza la inflight si existe, o crea una nueva (lazy)
  async getConnection(hostAlias: string): Promise<ssh2.Client> {
    if (this.connections.has(hostAlias)) return this.connections.get(hostAlias)!;
    if (this.inflight.has(hostAlias))   return this.inflight.get(hostAlias)!;

    const promise = this._openConnection(hostAlias)
      .then(client => {
        this.connections.set(hostAlias, client);
        this.inflight.delete(hostAlias);
        return client;
      })
      .catch(err => {
        this.inflight.delete(hostAlias);
        throw err;
      });

    this.inflight.set(hostAlias, promise);
    return promise;
  }

  // Tool calls
  async exec(params: SSHExecParams): Promise<SSHExecResult>
  async upload(params: SSHUploadParams): Promise<void>
  async download(params: SSHDownloadParams): Promise<void>

  // Cleanup graceful — ver §Ciclo de vida y teardown
  async closeAll(): Promise<void>
}
```

**El `Map<string, Promise>` en `inflight` es el mutex de establecimiento:** dos tool calls paralelas al mismo alias comparten la misma promesa de conexión en lugar de abrir dos sockets.

---

#### Estrategias de autenticación

| Método | Campo en config | Comportamiento |
|---|---|---|
| Clave privada (sin passphrase) | `privateKey: "~/.ssh/id_ed25519"` | Ruta expandida con `~`. El archivo se lee al abrir la conexión. |
| Clave privada (con passphrase) | `privateKey: "~/.ssh/id_ed25519"` + `passphrase: "keychain:mi-clave"` | La passphrase se resuelve según el prefijo (ver §Resolución de secretos). |
| SSH agent | `useAgent: true` | **Usa el agente para autenticarse** — `ssh2` se conecta al socket del agente (`SSH_AUTH_SOCK` en Linux/macOS, named pipe en Windows). No confundir con agent forwarding (reenviar el agente al host remoto), que es una feature distinta y no está soportada en v1. |
| Password | `password: "keychain:prod"` | Se resuelve según §Resolución de secretos. El password nunca se guarda en texto plano. |
| Jump host | `jumpHost: "bastion"` | TCP forwarding dentro de la conexión al bastión (ver §Jump hosts). |

**Resolución de secretos** (para `password` y `passphrase`):

```
"keychain:<alias>"  → keytar.getPassword('stratum-ssh', alias)
                      Fallback si keytar falla o no hay sesión de escritorio:
                        1. Variable de entorno STRATUM_SSH_<ALIAS_UPPER>_SECRET
                        2. Prompt interactivo (solo si stdin es TTY)
                        3. Error fatal descriptivo
"env:<VAR>"         → process.env[VAR]
                      Si no definida → error fatal descriptivo
"<valor literal>"   → el valor tal cual (no recomendado; queda en disco en la config)
```

**Windows y SSH agent:**

```typescript
// src/tools/ssh/inventory.ts
function resolveAgentSocket(): string {
  if (process.platform === 'win32') {
    // Intentar primero el named pipe de OpenSSH for Windows
    const opensshPipe = '\\\\.\\pipe\\openssh-ssh-agent';
    // Si no existe, intentar Pageant (PuTTY agent)
    return fs.existsSync(opensshPipe) ? opensshPipe : 'pageant';
  }
  const sock = process.env.SSH_AUTH_SOCK;
  if (!sock) throw new Error(
    'useAgent: true requiere SSH_AUTH_SOCK definido en el entorno. ' +
    'Ejecuta eval $(ssh-agent) o conecta un agente SSH.'
  );
  return sock;
}
```

---

#### Verificación de host key (TOFU y `known_hosts`)

> **Por qué es crítico:** `ssh2` sin `hostVerifier` no verifica la clave del servidor. Eso expone cada conexión a ataques MITM. Para una herramienta de administración de infraestructura, esto no es aceptable por defecto.

**Política por defecto: TOFU (Trust On First Use)**

```
Primera conexión a un host:
  1. ssh2 presenta la clave pública del servidor
  2. Stratum busca el alias en ~/.stratum/known_hosts (formato propio — ver abajo)
  3. Si no existe entrada:
     a. Mostrar fingerprint SHA-256 al usuario:
        ⚠  Host nuevo: prod-web (192.168.1.10)
           Fingerprint: SHA256:xK3m... (ED25519)
           ¿Confiar y añadir a known_hosts? (s/N)
     b. Si el usuario acepta: guardar la clave y continuar
     c. Si rechaza o no es TTY: abortar con tool_error
  4. Si existe entrada y la clave coincide: continuar (silencioso)
  5. Si existe entrada pero la clave NO coincide:
     → Abortar SIEMPRE (no hay override interactivo)
     → Emitir tool_error con recoverable: false:
```

```xml
<tool_error>
  <tool>ssh_exec</tool>
  <error>HOST KEY MISMATCH for 'prod-web' (192.168.1.10).
  Stored:   SHA256:xK3m... (ED25519)
  Received: SHA256:9pQr... (ED25519)
  This may indicate a MITM attack or the host was reinstalled.
  To update the key: stratum ssh trust prod-web --force</error>
</tool_error>
```

**Políticas disponibles:**

| `hostKeyPolicy` | Comportamiento |
|---|---|
| `"tofu"` (default) | TOFU: primera vez pregunta, después verifica. |
| `"strict"` | Requiere `hostKeyHash` (SHA-256 hex) en la config. Rechaza si no coincide exactamente. Para hosts críticos de producción. |
| `"insecure"` | Sin verificación. Solo para entornos de lab/desarrollo controlados. Emite warning al conectar. |

**Almacenamiento de `known_hosts`:** `~/.stratum/known_hosts.json` (no el formato OpenSSH, para evitar conflictos):

```json
{
  "prod-web": {
    "fingerprint": "SHA256:xK3m...",
    "algorithm":   "ssh-ed25519",
    "addedAt":     "2026-05-29T10:30:00Z",
    "host":        "192.168.1.10"
  }
}
```

**Comando para gestionar host keys:**
```bash
stratum ssh trust <alias>          # muestra el fingerprint actual y pregunta si confiar
stratum ssh trust <alias> --force  # actualiza la entrada (tras reinstalación del host)
stratum ssh trust <alias> --remove # elimina la entrada
```

---

#### Seguridad operacional: detección destructiva y `confirmAll`

**La detección de patrones destructivos en `ssh_exec` es una red de seguridad blanda, no un control real.**

Motivo: el campo `command` es un string que pasa a un shell remoto. Es trivialmente evasible — variable expansion, `base64 -d | sh`, here-docs, scripts que ya residen en el host. El escáner ve la cadena, no lo que se ejecuta.

Lo que sí hace: atrapar errores del LLM (comandos destructivos literales generados por descuido), igual que `bash` local.

**La defensa real en hosts remotos es `confirmAll: true`.**

```
Recomendación en el system prompt y en la config de ejemplo:
  - Hosts de producción → confirmAll: true siempre
  - Hosts de desarrollo/staging → confirmAll: false aceptable
```

Con `confirmAll: true`, **cualquier** `ssh_exec` sobre ese host requiere confirmación explícita del usuario, independientemente del comando:

```
⚠  El agente quiere ejecutar un comando en prod-web [confirmAll: true]:
   ssh_exec [prod-web]: ls -la /var/www/html

¿Continuar? (s/N) _
```

El `.stratumrc.json.example` incluirá los hosts de producción con `confirmAll: true` preconfigurado.

---

#### PTY y stdin — comandos interactivos

`ssh_exec` por defecto hace `exec` sin TTY. Esto cubre la mayoría de comandos de administración (`systemctl`, `df`, `ls`, scripts no interactivos). Pero **los siguientes casos fallan o se cuelgan** sin PTY:

- `sudo <comando>` cuando sudo pide password (bloquea hasta timeout)
- `apt install`, `dnf install` sin `-y` (pide confirmación en TTY)
- Cualquier herramienta que detecte `isatty()` y cambie comportamiento
- Editores (`vim`, `nano`) — no soportados en ningún modo

**Soluciones según el caso:**

```typescript
// Caso 1: sudo sin password en el host (mejor solución para automatización)
// Configurar NOPASSWD en /etc/sudoers del host — no requiere PTY ni stdin

// Caso 2: sudo con password — usar stdin (sin PTY)
ssh_exec({ host: 'prod-web', command: 'sudo -S systemctl restart nginx', stdin: 'mypassword\n' })
// stdin envía el password al prompt de sudo -S (lee de stdin, no de TTY)

// Caso 3: comando que necesita TTY real — usar pty: true
ssh_exec({ host: 'prod-web', command: 'sudo visudo', pty: true })
// Con PTY: stdout y stderr se mezclan, exit code puede ser 0 aunque el comando falle
// El LLM debe ser informado de esta limitación en la descripción del tool
```

**Comportamiento con `pty: true`:**
- `ssh2` alloca un pseudo-terminal en el servidor
- stdout y stderr se mezclan en un único stream
- El exit code puede no reflejar el resultado real en algunos casos
- El output incluye caracteres de control del terminal (escape sequences); `ssh_exec` los filtra antes de devolver el resultado al LLM

**Documentar en el system prompt:** el LLM debe saber que `sudo` en hosts remotos requiere `NOPASSWD` o `stdin` con la contraseña, y que `pty: true` mezcla stdout/stderr.

---

#### Límite de salida y protección del contexto

Un `journalctl`, `tail -f`, `cat /var/log/syslog` o cualquier comando de larga salida puede volcar megabytes al contexto del LLM, disparando compresión (§12.4) o reventando la ventana.

**Límites aplicados por `ssh_exec`:**

```typescript
const DEFAULT_MAX_BYTES = 256 * 1024; // 256 KB

// Dentro de _handleExec():
let totalBytes = 0;
let truncated  = false;

stream.on('data', (chunk: Buffer) => {
  if (truncated) return;
  totalBytes += chunk.length;
  if (totalBytes > maxBytes) {
    truncated = true;
    stream.signal('KILL');   // SIGKILL al proceso remoto
    return;
  }
  outputBuffer += chunk.toString();
});
```

Cuando se trunca, el resultado incluye un aviso explícito:

```xml
<ssh_result host="prod-web" exitCode="truncated" duration="1204ms" truncated="true" maxBytes="262144">
  <stdout>
    ... primeros 256 KB del output ...
    [OUTPUT TRUNCATED at 262144 bytes. Use head/grep/tail to limit output, or increase maxBytes in the tool call.]
  </stdout>
</ssh_result>
```

**Comandos no-terminantes** (`tail -f`, `watch`): el `timeout` (default 30s) los mata con SIGKILL en el host remoto. El resultado se devuelve truncado igual que arriba. El LLM debe evitar comandos que no terminan; se documenta en la descripción de la tool.

---

#### Jump hosts — algoritmo completo

```
SSHConnectionPool.getConnection("prod-web"):

  1. Leer config: prod-web.jumpHost = "bastion"

  2. getConnection("bastion")
     — si "bastion" tiene otro jumpHost, recursión (máx depth: 2)
     — si "bastion" está en inflight, await de la promesa existente (sin carrera)
     — connectTimeout: bastion.connectTimeout (default 10s); si expira → error fatal

  3. bastion.forwardOut(prod-web.host, prod-web.port, 'localhost', 0) → stream TCP

  4. new ssh2.Client().connect({
       sock:           stream,        // túnel TCP sobre la conexión del bastión
       connectTimeout: prod-web.connectTimeout,
       hostVerifier:   (key) => verifyHostKey('prod-web', key),  // SIEMPRE verificar
       ...prod-web-auth-config
     })

  5. Cachear "prod-web" en el pool
```

**Timeout total de la cadena:** cada hop tiene su propio `connectTimeout`. Un host muerto falla en `connectTimeout` ms, no en el timeout del comando. Ejemplo: bastión con 10s + host final con 10s = hasta 20s antes de fallar, dentro del timeout de comando (default 30s).

---

#### Ciclo de vida de las conexiones y reconexión

**Apertura:** lazy al primer uso — no al arrancar Stratum.

**Reconexión:** se distinguen dos escenarios:

| Escenario | Comportamiento |
|---|---|
| Conexión que se cae **durante la sesión** (ya establecida, error de red posterior) | Reintento en background con backoff: 2s → 4s → 8s (máx 3 intentos). Si hay una tool call esperando, se cola hasta que reconecte o supere el `commandTimeout`. |
| **Primera** apertura de una conexión que falla | No hay backoff. Falla inmediatamente con `tool_error` descriptivo. El agente puede reintentar si lo considera oportuno. |

Para reconexiones con jump host: primero se reconecta el bastión (si está caído), luego el host dependiente. El `inflight` Map previene la carrera.

**Teardown (`closeAll()`) — orden de cierre:**

```
1. Identificar dependencias: qué conexiones usan jump hosts
2. Cerrar primero las conexiones hoja (las que son destino, no bastiones)
3. Después cerrar los bastiones
4. Timeout por cierre: 2s por conexión; SIGKILL al proceso ssh2 si no responde
```

Cerrar el bastión antes que las conexiones que dependen de él causa errores en los streams dependientes. El orden inverso al de apertura es siempre seguro.

---

#### Log de auditoría

Todos los comandos remotos ejecutados se registran en `~/.stratum/logs/ssh-audit.jsonl`:

```json
{"timestamp":"2026-05-29T10:30:00Z","sessionId":"sess_abc","host":"prod-web","command":"systemctl restart nginx","exitCode":0,"durationMs":342,"truncated":false}
{"timestamp":"2026-05-29T10:31:00Z","sessionId":"sess_abc","host":"prod-web","command":"rm -rf /tmp/cache","exitCode":0,"durationMs":89,"truncated":false}
```

- Rotación por tamaño: 10 MB → `ssh-audit.jsonl`

El `sessionId` viaja por `RunOptions` → `ToolContext`. Para que exista desde el primer turno, `chat` genera el id **al arrancar la sesión**, no al guardarla (antes del Hito 9 se generaba dentro de `SessionStore.save`); `stratum run`, que es one-shot y no persiste sesión, usa uno efímero que correlaciona los comandos de una misma invocación; y los subagentes heredan el del padre, de modo que lo que ejecuta un hijo se atribuye a la misma conversación.

**Trampas de `ssh2` a no re-introducir** (ambas descubiertas verificando el CLI compilado, no por los tests):

1. `ssh2` emite `error` de forma **asíncrona** incluso después de que la promesa de conexión se haya resuelto o rechazado (típicamente `Connection lost before handshake` tras un `destroy`). Un `error` sin listener en un `EventEmitter` **tumba el proceso entero**: el listener debe montarse antes de `connect()` y ser permanente, distinguiendo internamente si la promesa ya se resolvió.
2. El singleton del pool no puede sustituirse sin cerrar el anterior: sus sockets siguen vivos y mantienen abierto el event loop.

---

### 12.15 — Modo Plan & Execute

**Decisión: el modo plan es el loop ReAct con el toolset restringido + un tool de cierre (`present_plan`), no un `Planner` con una sola llamada estructurada. Misma filosofía que cerró el Hito 2.5 para `/init`: la calidad del plan emerge del stack completo (system prompt + exploración real + loop sin recortes), no de un pipeline dedicado.**

Tres fases secuenciales dentro de la misma sesión. La UI de cada fase está en [§5.4 de STRATUM_UI_SPECIFICATION.md](./STRATUM_UI_SPECIFICATION.md#54-modo-plan--execute).

#### Activación y `RunOptions`

```typescript
// src/agent/types.ts — extensión de RunOptions
interface RunOptions {
  // ...campos existentes (destructivePolicy, onConfirmDestructive, compressionMode)...
  mode?: 'normal' | 'plan';                 // default 'normal'. 'plan' arranca la Fase 1
  onApprovePlan?: (plan: Plan) => Promise<PlanDecision>;
  autoApprovePlan?: boolean;                // run --yes / --approve-plan
}

type PlanDecision =
  | { decision: 'approve' }
  | { decision: 'edit'; plan: Plan }        // plan editado por el usuario → re-gate
  | { decision: 'reject' };
```

- Chat: `/plan <tarea>` despacha un turno con `mode: 'plan'`; `onApprovePlan` lo resuelve `<PlanApproval>`.
- `run`: `stratum run --plan "tarea"`; `onApprovePlan` se resuelve por readline (TTY) o por `autoApprovePlan` (`--yes`). Sin TTY y sin `--yes` → el plan es el entregable, no se ejecuta (sale `0`).
- CI/piped: igual que arriba — nunca ejecuta sin aprobación explícita.

#### Fase 1 — Planificación (ReAct read-only)

El `ReactLoop` arranca con `mode: 'plan'`. El `ToolDispatcher` aplica un **allowlist read-only**:

```typescript
const PLAN_MODE_ALLOWLIST = new Set([
  'read_file', 'glob', 'list', 'grep',
  'web_search', 'web_fetch', 'recall_decisions',
  'present_plan',                            // el tool de cierre
]);
```

Toda tool fuera del allowlist (incluidas las MCP de escritura) se rechaza ANTES de ejecutar con un `tool_error` recuperable inyectado al modelo: `"Plan mode: tool '<name>' is disabled until the plan is approved. Use read-only tools to explore, then call present_plan."`. Esto reaprovecha el mecanismo de "inject & recover" de §12.3 — el modelo recibe el error y reorienta, no aborta.

El system prompt recibe un preámbulo de modo plan (inyectado solo cuando `mode === 'plan'`):

```
You are in PLAN MODE. Explore the codebase with read-only tools to understand the
task. Do NOT make any changes. When you have a concrete, ordered plan, call
present_plan with the steps. Each step must be a single, verifiable unit of work.
```

Tool de cierre:

```typescript
// src/agent/planner.ts
{
  name: 'present_plan',
  description: 'Present the final ordered plan for user approval. Call this once, '
    + 'when exploration is complete. After this you cannot use read-only tools again '
    + 'in this phase.',
  schema: z.object({
    summary: z.string().describe('One-line description of what the plan accomplishes'),
    steps: z.array(z.object({
      title:  z.string().describe('Short imperative title of the step'),
      detail: z.string().optional().describe('Optional implementation note'),
    })).min(1),
  }),
}
```

Al ejecutarse `present_plan`, el loop:
1. Construye el `Plan` (asigna `id = step_<n>` y `status: 'pending'` a cada paso).
2. Emite `{ type: 'plan_proposed', plan }`.
3. **Suspende** y espera `RunOptions.onApprovePlan(plan)` (Fase 2). No se emite `done` aún — el turno sigue vivo.

#### Fase 2 — Gate de aprobación

`onApprovePlan` devuelve un `PlanDecision`:

- `approve` → Fase 3.
- `edit` → el loop adopta el `plan` editado (los `id` se re-asignan), re-emite `plan_proposed` y vuelve a llamar a `onApprovePlan`. No se re-explora.
- `reject` → el loop emite `{ type: 'done', stopReason: 'stop' }` sin ejecutar nada; la sesión vuelve a `mode: 'normal'`.

Al aprobarse, el plan se escribe por primera vez al disco del proyecto (ver *Persistencia y reanudación* abajo). Ese fichero —no la sesión— es la fuente de verdad del progreso.

#### Fase 3 — Ejecución (ReAct full, estados vivos)

El loop conmuta a `mode: 'execute'`:
- Se restaura el `ToolRegistry` completo; la **política destructiva normal vuelve a aplicar** (un paso con `bash rm` dispara la confirmación de §12.5 igual que en modo normal).
- El plan aprobado se inyecta en el contexto como mensaje de sistema/usuario: el checklist de trabajo con sus `id`.
- Se añade el tool `update_plan` al registry:

```typescript
{
  name: 'update_plan',
  description: 'Update the status of a plan step. Call when you start a step '
    + '(in_progress), finish it (done), or decide to skip it (skipped).',
  schema: z.object({
    stepId: z.string(),
    status: z.enum(['in_progress', 'done', 'skipped']),
  }),
}
```

Cada `update_plan` válido emite `{ type: 'plan_step_update', stepId, status }`. La UI actualiza `<PlanView>` in-place. El modelo es instruido en el preámbulo de ejecución para marcar `in_progress` antes de trabajar un paso y `done` al terminarlo.

> **Aprobar-una-vez (no checkpoints por paso):** tras `approve`, el agente ejecuta el plan de corrido en un único turno ReAct. No hay re-aprobación entre pasos (decisión del diseño, estilo Codex/Claude Code). El control fino sigue existiendo vía la confirmación destructiva por tool de §12.5, que es ortogonal al plan.

**Cierre:** cuando el loop alcanza `stop` (o `max_iterations`/`cancelled`/`error`), emite `done`. La UI colapsa `<PlanView>` a una línea de resumen (completado vs. incompleto según queden pasos `pending`). El fichero de plan se conserva hasta que se complete o el usuario lo descarte.

#### Persistencia y reanudación tras caída

**Decisión: el plan es la fuente de verdad del progreso y se persiste de forma incremental en la carpeta `.stratum/` del proyecto, no en la sesión global (`~/.stratum/sessions/`).** El objetivo es que un cuelgue duro (crash, `kill`, corte de luz) no pierda el avance — análogo a la invariante de `decisions.json` (§12.7): el dato sobrevive aunque el proceso muera.

**Ubicación — carpeta `.stratum/` de proyecto (concepto nuevo):**

```
<projectRoot>/.stratum/
  plans/
    sess_20260619_143022_abc.json   # un fichero por sesión, nombrado por sessionId
```

- `<projectRoot>` es la raíz del proyecto activo (la misma que resuelve el cwd / git root para `STRATUM.md` y `.stratumrc.json`).
- **La CLI crea `.stratum/` y `.stratum/plans/` de forma recursiva si no existen** (al aprobar el primer plan), igual que `ensureInstallDir` hace con `~/.stratum/mcp/` (§12.8.1). Si la creación falla (permisos, FS de solo lectura), el modo plan degrada con un `warning` y cae a persistencia en memoria — el plan sigue ejecutándose, solo se pierde la recuperación ante caída.
- Se recomienda añadir `.stratum/` al `.gitignore` (estado de trabajo transitorio, no artefacto versionable). El `/init` y `stratum init` añadirán la línea si generan/actualizan un `.gitignore`.

**Escritura incremental (escritura atómica `write-temp + rename`, patrón de `decisions.ts`):**

1. Al **aprobar** (Fase 2): se escribe el fichero completo con todos los pasos en `pending`/el estado editado.
2. En **cada `plan_step_update`** (Fase 3): se reescribe el fichero con el nuevo estado del paso antes de continuar el loop. Coste despreciable (objeto pequeño).
3. Al **cerrar** con todos los pasos `done`/`skipped`: el fichero se conserva (auditoría); un `stratum plan clean` opcional o el `prune` lo elimina pasado un TTL.

**Schema del fichero de plan:**

```json
{
  "sessionId": "sess_20260619_143022_abc",
  "createdAt": "2026-06-19T14:30:22Z",
  "updatedAt": "2026-06-19T14:41:08Z",
  "status": "in_progress",
  "plan": {
    "summary": "Refactor del ProviderRouter para fallback ponderado",
    "steps": [
      { "id": "step_1", "title": "Extraer weightedPick()",        "status": "done" },
      { "id": "step_2", "title": "Añadir campo weight al schema",  "status": "done" },
      { "id": "step_3", "title": "Cablear en advanceProvider()",   "status": "in_progress" },
      { "id": "step_4", "title": "Tests del reparto ponderado",    "status": "pending" }
    ]
  }
}
```

La sesión global (`~/.stratum/sessions/*.json`) guarda solo una **referencia** (`planRef`: ruta relativa al `.stratum/plans/` del proyecto), no una copia del plan, para evitar divergencia entre las dos fuentes.

**Reanudación (`stratum sessions resume <id>` / `--resume`):** ver §12.6. En resumen: si la sesión trae un `planRef` a un plan con `status: 'in_progress'`, el preámbulo de reanudación re-inyecta el estado y el agente continúa desde el primer paso no terminado. El paso que quedó `in_progress` se considera **ambiguo** (pudo aplicarse a medias): el preámbulo instruye al agente a **verificar** ese paso (releer el fichero/estado real) antes de marcarlo `done`; los pasos `done` se dan por buenos.

#### Archivos afectados

```
src/agent/planner.ts        ← NUEVO: Plan/PlanStep types, present_plan + update_plan tools,
                              allowlist read-only, preámbulos de plan/execute
src/agent/types.ts          ← +eventos plan_proposed/plan_step_update, +RunOptions.mode/onApprovePlan
src/agent/harness.ts        ← ReactLoop: ramas mode==='plan'/'execute', filtro del dispatcher,
                              suspensión en present_plan
src/agent/core.ts           ← StratumAgent.run() acepta mode; reset por turno
src/agent/system-prompt.ts  ← preámbulos condicionales de plan/execute
src/cli/commands/run.ts     ← flag --plan, --yes/--approve-plan, onApprovePlan readline
src/cli/ui/PlanView.tsx     ← NUEVO (pinned, estados vivos)
src/cli/ui/PlanApproval.tsx ← NUEVO (gate A/E/R)
src/cli/ui/session-commands.ts ← /plan en autocompletado
src/session/types.ts        ← +planRef?: string (ruta relativa al plan en .stratum/plans/)
src/agent/plan-store.ts     ← NUEVO: ruta .stratum/plans/, ensurePlanDir (auto-crea),
                              escritura atómica incremental, load para resume
```

#### Tests mínimos

- `planner.test.ts`: allowlist rechaza tools mutantes en `mode:'plan'`; `present_plan` produce `plan_proposed` con ids/estados correctos; `update_plan` con `stepId` inexistente → `tool_error`.
- `harness.test.ts`: la suspensión tras `present_plan` espera `onApprovePlan`; `reject` emite `done` sin tool calls de escritura; `edit` re-emite `plan_proposed`.
- `plan-store.test.ts`: crea `.stratum/plans/` si no existe; escritura atómica en cada `plan_step_update`; degradación a memoria + `warning` si el FS es de solo lectura; `load` reconstruye el `Plan` para reanudar.
- `run` (integración): `--plan` sin TTY y sin `--yes` imprime el plan y sale `0` sin ejecutar.

#### Estado de implementación (Hito 7, cerrado 2026-06-19)

Implementado y verificado (290/290 tests, lint y typecheck limpios, build `tsup` OK). La implementación sigue esta sección salvo las **desviaciones** que se documentan aquí para que la spec refleje el código real:

- **`PlanDecision` sin variante `edit`.** El tipo quedó `{ decision: 'approve'; plan: Plan } | { decision: 'reject' }`. La edición del plan **no** cruza el límite del protocolo ni re-emite `plan_proposed`: ocurre dentro de `<PlanApproval>` sobre una copia de trabajo local (teclas E → edición inline ↑↓/Enter/d/n, luego A). Al aprobar, `approve` lleva el plan final (posiblemente editado) y el loop lo usa tal cual. Resultado equivalente al `edit` de la spec, pero el re-gate es local de la UI, no del `ReactLoop`.
- **`approve` lleva el plan.** Derivado de lo anterior: `approve` incluye `plan: Plan` (el editado o el original), en vez de `{ decision: 'approve' }` a secas.
- **`AgentMode` expone `'execute'`.** `RunOptions.mode` es `'normal' | 'plan' | 'execute'` (no solo `'normal' | 'plan'`). `'execute'` se usa internamente en la transición de Fase 3 y también permite inyectar un plan ya aprobado directamente (`RunOptions.plan`) para la reanudación, sin pasar por la Fase 1/2.
- **`--yes` sin `autoApprovePlan`.** No se añadió `RunOptions.autoApprovePlan`; `stratum run --plan --yes`/`--approve-plan` se resuelve dentro del `onApprovePlan` de `run.ts` (devuelve `approve` directo). Mismo comportamiento, un campo menos.
- **Preámbulos por mensaje, no en `system-prompt.ts`.** El preámbulo de plan se inyecta envolviendo la tarea con `PLAN_MODE_PROMPT` como mensaje de usuario (igual que `INITIALIZE_PROMPT` en `/init`); el checklist de ejecución se inyecta como **tool result** de `present_plan` al aprobar. `system-prompt.ts` no se tocó.
- **Layout de ficheros.** Los helpers viven en `src/agent/plan.ts` (no `planner.ts`); las tools de control en `src/tools/plan/{present-plan,update-plan}.ts` (registradas en `tools/index.ts` e **interceptadas por el loop**, no despachadas); el filtro de allowlist es `isToolVisibleInMode` + `toToolSchemas(mode)` en `tools/registry.ts`; el store es `src/session/plan-store.ts` (no `src/agent/plan-store.ts`).
- **Allowlist con nombres reales.** `PLAN_ALLOWLIST` usa `list_directory` (nombre real de la tool), no `list` como aparece en el pseudocódigo de arriba.
- **Fichero de plan.** Nombrado por id propio (`plan_YYYYMMDD_HHMMSS_<rnd>`), no por `sessionId`; schema `{ task, status, plan, createdAt, updatedAt }`. La sesión guarda `planRef` (nombre relativo en `.stratum/plans/`) y la reanudación inyecta `buildResumePreamble` (verifica el paso `in_progress` antes de darlo por bueno). Persistencia best-effort (escritura atómica temp+rename); un fallo de FS no aborta el loop (degrada a sin-persistencia). **Pendiente respecto a la spec:** no se añade automáticamente `.stratum/` al `.gitignore` ni se emite un `warning` explícito al usuario si la carpeta no se puede crear (solo se registra en el log).
- **Tests.** `agent/plan.test.ts` (helpers: roundtrip markdown, allowlist, `makePlanFromProposal`, `isPlanComplete`) y `agent/plan-flow.test.ts` (flujo en `ReactLoop`: `plan_proposed`, rechazo sin ejecutar, aprobación→`execute`+`plan_step_update`, rechazo de tool mutante en modo plan).

---

### 12.16 — Multi-agente: delegación de tareas a subagentes (Hito 8)

**Decisión: un subagente es una instancia del mismo `ReactLoop` con contexto aislado, lanzada por una tool de control (`delegate_task`) interceptada por el loop padre — no una clase nueva ni un pipeline de orquestación. Misma filosofía que cerró el Hito 2.5 (`/init`) y el Hito 7 (plan): la capacidad emerge de reutilizar el stack completo con el toolset y el system prompt restringidos por un *perfil*, no de arquitecturas paralelas.** Los "agentes especializados" (`code`, `shell`, `research`) son **perfiles de configuración** —prompt, tools permitidas, modelo y presupuesto—, no subclases. Esto evita la duplicación prematura y deja un único loop que mantener.

El Hito 8 se parte en tres sub-hitos incrementales. **Cada problema difícil aparece junto con la herramienta que lo hace tratable; nada de paralelismo hasta que la UI lo pueda representar.**

| Sub-hito | Alcance | Qué NO incluye |
|---|---|---|
| **8A — Delegación mínima** | Una tool `delegate_task`; contexto aislado; profundidad = 1 (sin recursión); **ejecución estrictamente secuencial (concurrencia = 1)**; resultado estructurado y truncado; perfiles básicos vía config | Sin paralelismo, sin árbol Ink, sin reanudación de subagentes, sin resolución de conflictos |
| **8B — Robustez** | Cancelación y propagación de errores; presupuestos (iteraciones/tiempo duros, tokens best-effort); logs (`agent.subagent`); reanudación con estado `interrupted`; write-log por subagente; persistencia de resultados; tests de integración | Sin paralelismo aún (eso es 8C), sin UI de árbol, sin detección de conflictos (requiere paralelismo) |
| **8C — UX y especialización** | Ejecución **paralela** acotada por **semáforo** que respeta `maxConcurrency`; **mutex** compartidos para confirmaciones destructivas y escrituras de memoria; árbol Ink (`<AgentTree>`); evento `subagent_event`; detección de conflictos de fichero; perfiles `code`/`shell`/`research` afinados | — |

> **Por qué 8A es estrictamente secuencial.** El paralelismo genera el ~80% de los problemas duros: conflictos sobre el mismo fichero, *interleaving* de eventos en la UI, *interleaving* de confirmaciones destructivas (varios prompts a la vez sobre una sola TTY) y carreras sobre el store de memoria (§12.7, singleton por ruta). Con concurrencia = 1, "dos agentes tocando el mismo fichero" simplemente no existe en 8A, y el gate destructivo del subagente burbujea limpio al padre porque nunca hay dos a la vez. El paralelismo entra en 8C, donde el árbol Ink ya puede representarlo.

#### Tool de control `delegate_task` (Hito 8A)

Como `present_plan`/`update_plan` (§12.15), `delegate_task` **no se despacha como una tool normal**: el `ReactLoop` la intercepta, instancia un loop hijo, lo ejecuta a término y devuelve el `SubagentResult` como tool result (mecanismo *inject & recover* de §12.3). Vive en `src/tools/agent/delegate.ts`, registrada en `tools/index.ts`.

```typescript
// src/tools/agent/delegate.ts
{
  name: 'delegate_task',
  description: 'Delegate a self-contained subtask to an isolated subagent. The subagent '
    + 'starts with a clean context (only the task description + cwd), runs to completion, '
    + 'and returns a compact structured result. Use for well-scoped work that would bloat '
    + 'this conversation (large-file exploration, focused refactors, research sweeps). '
    + 'Subagents cannot delegate further.',
  schema: z.object({
    task:    z.string().describe('Self-contained task description. The subagent does NOT see this conversation.'),
    profile: z.string().default('general')
              .describe('Name of an agent profile. Resolved and validated at runtime against the loaded profiles.'),
    context: z.array(z.string()).optional()
              .describe('Paths to files relevant to the task. The subagent reads them itself; they are shared, '
                      + 'mutable working files — NOT a read-only snapshot.'),
  }),
}
```

> **Perfil dinámico, no `z.enum` (corrección).** Como los perfiles son ficheros sueltos que el usuario puede crear (`~/.stratum/agents/<name>.md`), el schema usa `z.string()` y la **validación es en runtime**: el loop resuelve el `profile` contra los perfiles cargados por el `ProfileLoader`; si no existe, devuelve un `tool_error` recuperable (`"unknown profile '<name>'; available: general, code, shell, research, ..."`) en vez de fallar en la validación del schema. Un `z.enum` fijo contradiría el descubrimiento dinámico de perfiles.

El loop padre, al interceptarla:
1. Resuelve el perfil **en runtime** contra el `ProfileLoader` (ver abajo) → toolset permitido + modelo/provider + presupuesto + política destructiva. Perfil inexistente → `tool_error` recuperable.
2. Emite `{ type: 'subagent_started', subagentId, profile, task }`.
3. Construye un `ReactLoop` hijo con su propio `messages`, su `ContextManager`, **su propia instancia de `ProviderRouter`** (ver *Router por hijo* abajo) y el `AbortSignal` del padre encadenado (`AbortSignal.any`).
4. Ejecuta el hijo a término (en 8A, **de forma secuencial y bloqueante** dentro del turno del padre).
5. Emite `{ type: 'subagent_completed', subagentId, result }` e inyecta el `SubagentResult` (serializado y **truncado**) como tool result del `delegate_task`.

**Profundidad = 1, *enforced* en código:** el subagente nunca ve `delegate_task` en su toolset (se filtra vía `isToolVisibleInMode`/`toToolSchemas`, extendido de "mode" a "profile"). Esto elimina por construcción árboles, ciclos y explosión combinatoria. La recursión controlada (depth ≤ N) queda fuera de alcance del Hito 8.

#### Aislamiento de contexto

**Decisión: contexto aislado por defecto. El subagente NO hereda el historial de conversación del padre.** Recibe únicamente: la `task`, el `cwd`, y opcionalmente referencias (rutas) a ficheros relevantes que él mismo leerá con `read_file`. Devuelve un `SubagentResult` **compacto**. El `ContextManager` del padre nunca ve el historial interno del hijo — solo el resultado.

Ese es el beneficio central: el subagente quema **su propia** ventana de contexto explorando, y devuelve algo pequeño. Para no reintroducir *bloat* en el padre, **el resultado tiene un cap de tamaño** y se trunca/resume con el mecanismo de `tools/truncate.ts` (~30k chars como el resto de tool outputs, o un cap menor configurable) antes de inyectarse.

| Recurso | Política |
|---|---|
| Historial de conversación | **No se copia.** Solo `task` + `cwd` + refs de ficheros. |
| Filesystem | **Compartido** (mismo cwd). Fuente de los conflictos → tratada en 8B/8C. |
| Store de memoria (`decisions.json`/`vectors.db`) | **Compartido** (singleton por ruta, §12.7). En 8A secuencial es seguro; en 8C requiere serializar escrituras (ver abajo). |
| Conexiones MCP (`McpManager`) | **Compartidas** con el padre. **No** se levantan servers nuevos por subagente (re-arrancar stdio es carísimo y rompe heartbeat/backoff de §12.8). |
| `ProviderRouter` | **Instancia propia por hijo** (no compartida). Ver *Router por hijo* abajo. |
| Provider/modelo | Por perfil — el subagente puede usar otro provider/modelo que el padre (ver abajo). |
| Resultado | `SubagentResult` compacto y truncado de vuelta al padre. |

**Router por hijo (corrección).** `ProviderRouter` es **mutable** (`switchProvider`, `advanceProvider`, estado de fallback). Compartir la instancia del padre permitiría que un fallback o un cambio de modelo del hijo alterase silenciosamente al padre. Por eso cada subagente **construye su propia instancia de `ProviderRouter`** a partir de la config (es barato; no abre conexiones persistentes), inicializada al provider/modelo de su perfil. El estado de fallback del hijo muere con el hijo. Lo único compartido a nivel de proveedores es la config inmutable de origen.

#### Schema de mensajes y resultados

```typescript
// src/agent/subagent.ts
interface SubagentTask {
  id:       string;            // sub_YYYYMMDD_HHMMSS_<rnd>
  task:     string;
  profile:  string;            // nombre de perfil resuelto
  context?: string[];          // rutas de ficheros (no contenidos)
  budget:   SubagentBudget;
}

interface SubagentBudget {
  maxIterations: number;       // tope de iteraciones del loop hijo (límite duro, siempre disponible)
  maxTokens?:    number;       // best-effort: solo si el backend devuelve usage; si no, se ignora (ver abajo)
  timeoutMs?:    number;       // pared de tiempo → AbortSignal (límite duro, siempre disponible)
}

interface SubagentResult {
  id:           string;
  status:       'completed' | 'failed' | 'cancelled' | 'budget_exceeded' | 'interrupted';
  summary:      string;        // resumen en lenguaje natural (lo que el padre realmente consume)
  filesChanged: { path: string; action: 'created' | 'modified' | 'deleted' }[];
  decisions?:   string[];      // ids de decisiones guardadas (§12.7), por trazabilidad
  usage:        { iterations: number; tokens?: number; durationMs: number };
  error?:       string;        // presente si status !== 'completed'
}
```

Inyección de vuelta al padre como tool result (XML, estilo del resto de tools):

```xml
<subagent_result id="sub_20260620_team_a" profile="code" status="completed" iterations="7" durationMs="18204">
  <summary>Extraído weightedPick() a providers/utils.ts y cableado en advanceProvider(). 12 tests verdes.</summary>
  <files_changed>
    <file path="src/providers/utils.ts" action="modified" />
    <file path="src/providers/router.ts" action="modified" />
  </files_changed>
</subagent_result>
```

#### Eventos (sesiones, logs, UI)

Extensión de `AgentEvent` (§12.1):

```typescript
// src/agent/types.ts
| { type: 'subagent_started';   subagentId: string; profile: string; task: string }
| { type: 'subagent_progress';  subagentId: string; note: string }       // opcional, 8B+
| { type: 'subagent_completed'; subagentId: string; result: SubagentResult }
// 8C — re-emite los AgentEvent del hijo envueltos, para que la UI/árbol vea sus tool calls anidados:
| { type: 'subagent_event';     subagentId: string; event: AgentEvent }
```

- **8A vs 8C (corrección).** `started/progress/completed` basta para el bloque colapsable de 8A, pero **no** permite mostrar los tool calls internos del hijo. Para el árbol vivo de 8C se añade `subagent_event`, que **envuelve cada `AgentEvent` del loop hijo** (`tool_call_start`, `token`, etc.) etiquetado con su `subagentId`. El reducer de la UI lo desanida bajo el nodo del subagente correspondiente. Esto se introduce en 8C junto con `<AgentTree>`; en 8A no se emite (el bloque colapsable solo necesita start/complete).
- **Logs:** namespace nuevo `agent.subagent` (start/complete, presupuesto agotado, fallos), sumándose a los subsistemas instrumentados existentes (`provider`, `agent.loop`, `tools`, `mcp`).
- **UI (8A):** el subagente se renderiza como un **bloque colapsable** estilo `ToolCallBlock` (pending/running/completed/error). El árbol vivo (`<AgentTree>`) se difiere a 8C, cuando hay paralelismo que justifique representar la jerarquía.

#### Presupuestos, cancelación y errores (Hito 8B)

- **Presupuestos:** el subagente lleva su propio `maxIterations` + `maxTokens` + `timeoutMs` (de `SubagentBudget`, default por perfil). Agotar cualquiera cierra el hijo con `status: 'budget_exceeded'` y devuelve el resultado parcial — no aborta al padre.
- **Defaults del presupuesto:** lo que un perfil no declara en `budget` lo pone la config al lanzar el hijo (`resolveSubagentBudget`): `agents.subagentTimeoutMs` (30 min; `0` = sin límite de tiempo) y `agents.subagentMaxIterations` (50). Agotar el tiempo es `budget_exceeded`, no `cancelled`: el error que recibe el padre dice el límite alcanzado y que el trabajo parcial puede estar en disco.
- **`maxTokens` es best-effort (corrección).** `maxIterations` y `timeoutMs` son **límites duros** que no dependen de métricas del modelo y siempre aplican. `maxTokens`, en cambio, solo puede aplicarse si el backend devuelve `usage` en la respuesta; **muchos backends locales (Ollama, llama.cpp) no lo devuelven o lo devuelven incompleto.** Política: si hay `usage` real se cuenta; si no, `maxTokens` se ignora y el control de coste recae enteramente en `maxIterations` + `timeoutMs` (no se hace estimación por tokenizer en el Hito 8 — añade dependencia y es imprecisa entre modelos). El `SubagentResult.usage.tokens` queda `undefined` cuando no hay métrica, y se registra un `debug` en `agent.subagent`.
- **Cancelación:** reutiliza el `AbortSignal` combinado de §12.12. La cancelación del padre (Ctrl+C) **propaga** a los hijos vía el signal encadenado; el `timeoutMs` aporta un segundo signal por `AbortSignal.any`.
- **Propagación de errores:** un fallo del subagente **nunca tumba al padre**. Se captura y se devuelve como `SubagentResult{ status:'failed', error }`, que el padre recibe como tool result recuperable (*inject & recover*, §12.3) y decide cómo seguir.
- **Concurrencia acotada (8C, corrección):** `Promise.allSettled` recoge resultados pero **no limita la concurrencia por sí mismo**. La ejecución paralela de 8C usa un **semáforo/cola** que nunca lanza más de `agents.maxConcurrency` hijos a la vez; los fallos parciales se recogen con `allSettled` sobre las tareas admitidas. Además, dos **mutex** compartidos protegen los recursos compartidos: uno serializa las confirmaciones destructivas contra la TTY única del padre (§Confirmaciones) y otro serializa las escrituras al store de memoria singleton (§12.7).

#### Confirmaciones destructivas en subagentes

**Decisión: el subagente no posee la TTY ni la UI; nunca promptea por su cuenta. La confirmación burbujea al `onConfirmDestructive` del padre (§12.5), que es el único dueño de la interacción.** Cada perfil define una `destructivePolicy` por defecto:

| Perfil | `destructivePolicy` por defecto | Racional |
|---|---|---|
| `research` | `deny` | Solo lee/busca; no debería escribir. |
| `code` | `ask` (burbujea al padre) | Ejecuta `bash`; los comandos destructivos confirman vía el `<DestructiveConfirm>` del padre. |
| `shell` | `ask` | Ejecuta `bash`; máxima cautela. |
| `general` | hereda la del padre | — |

> **Qué cubre `ask` hoy (corrección).** `destructivePolicy` gobierna el **gate destructivo existente** (§12.5), que **solo se dispara para tools marcadas `destructive`/`isDestructive`**. Hoy eso es **únicamente `bash` con patrones destructivos** (`rm`, `dd`, `mkfs`, `DROP`, …): `write_file`, `edit_file` y `read_file` tienen `destructive: false` y **no** confirman. Por tanto `code: ask` confirma *comandos shell peligrosos*, **no** las ediciones de fichero. Esto es coherente con el modo normal y con `/init`. Decisión para el Hito 8: **no** se introduce una política nueva de confirmación por mutación de fichero — sería un cambio transversal que también afectaría al modo normal y excede el alcance. Si en el futuro se quiere "confirmar toda escritura de un subagente", se modelará como un knob de perfil aparte (`confirmWrites: true`) que envuelva las tools mutantes con un `isDestructive` dinámico; queda anotado como mejora futura, fuera del Hito 8.

En **8A (secuencial)** esto funciona limpio: nunca hay dos prompts simultáneos sobre una sola TTY. En **8C (paralelo)** el gate destructivo debe **serializarse** —igual que ya hace el `ToolDispatcher` con la fase de confirmación (§12.9, nunca dos prompts a la vez)—: los subagentes en paralelo encolan sus confirmaciones contra un **mutex compartido** sobre el callback único del padre.

#### Conflictos sobre el mismo fichero (Hito 8C)

**Decisión: detección *best-effort*, no garantía. No se construye merge ni CRDT. Se diseña para tareas disjuntas y se *detectan y reportan* las colisiones que se puedan observar.** En 8A el problema no existe (secuencial). En 8C:

1. Las tareas se reparten por directorio/fichero (partición advisory en la descripción de la tarea).
2. **Registro de escrituras desde las tools (no solo `context`).** La fuente de verdad de "qué tocó cada hijo" es un **write-log por subagente** alimentado por las propias tools mutantes: `write_file`/`edit_file` registran el path que escriben y `bash` registra (best-effort) los paths afectados que se puedan inferir. Esto es necesario porque comparar solo `hash + mtime` de los ficheros de `context` **no cubre** ficheros descubiertos después, ficheros nuevos, ni mutaciones vía `bash`. El `context` aporta una baseline opcional de hashes de partida, pero no delimita el conjunto de escrituras.
3. Si dos subagentes paralelos escriben el mismo path (intersección de write-logs, o hash de partida cambiado bajo los pies de uno), el orquestador **reporta un `warning`** y lo refleja en `filesChanged`. No se intenta fusionar; la resolución la decide el padre o el usuario.

> **Límites reconocidos:** un `bash` que escribe por redirección o un proceso hijo que toca ficheros fuera de lo inferible puede escapar al write-log. La detección reduce el riesgo, no lo elimina; la primera línea de defensa sigue siendo el diseño de tareas disjuntas.

#### Perfiles de agente (configuración, no clases)

**Decisión: cada perfil es un fichero suelto en `~/.stratum/agents/<name>.md` (global) o `<projectRoot>/.stratum/agents/<name>.md` (proyecto, tiene prioridad), estilo subagentes de Claude Code. El formato es markdown con frontmatter YAML: el frontmatter lleva la config estructurada, el cuerpo es el `systemPromptFragment`.** Añadir un perfil nuevo es crear un fichero; no toca código ni `.stratumrc.json`. `.stratumrc.json` conserva solo los ajustes globales del subsistema (`agents.{defaultProfile,maxConcurrency}`), no los perfiles en sí.

```markdown
<!-- ~/.stratum/agents/research.md -->
---
allowedTools: [read_file, glob, list_directory, grep, web_search, web_fetch, recall_decisions]
provider: fast            # p.ej. modelo barato/rápido para barrido
model: qwen2.5:7b
destructivePolicy: deny
budget: { maxIterations: 15, timeoutMs: 120000 }
---
You are a research subagent. Explore and summarize. Do not modify files.
```

```markdown
<!-- ~/.stratum/agents/code.md -->
---
allowedTools: [read_file, glob, list_directory, grep, edit_file, write_file, bash]
provider: main
destructivePolicy: ask
budget: { maxIterations: 40, timeoutMs: 600000 }
---
You are a coding subagent. Implement the task and verify with tests.
```

```jsonc
// .stratumrc.json — solo ajustes globales del subsistema, NO los perfiles
{
  "agents": {
    "defaultProfile": "general",
    "maxConcurrency": 1            // 8A=1; 8C permite >1
  }
}
```

Un `ProfileLoader` (`src/agent/profiles.ts`) descubre los ficheros de ambas carpetas al arrancar, parsea frontmatter + cuerpo, valida con Zod y mergea con prioridad de proyecto sobre global (mismo patrón que `STRATUM.md`, §Memoria). El perfil `general` está embebido por defecto (no requiere fichero).

- **Provider/modelo por subagente:** soportado de base — `ProviderRouter` ya tiene `switchProvider` y selección por instancia (Hito 6). Justifica los perfiles: `research` en modelo rápido/barato, `code` en el fuerte.
- **Toolset por perfil:** reutiliza el filtrado de toolset por modo del Hito 7 (`isToolVisibleInMode` + `toToolSchemas`), generalizado de "mode" a "profile/toolset". Cero duplicación.
- **System prompt:** el `systemPromptFragment` se inyecta envolviendo la `task` como mensaje de usuario (patrón de `INITIALIZE_PROMPT`/`PLAN_MODE_PROMPT`), no en `system-prompt.ts`. El `<env>` del hijo marca que **es un subagente** para que no intente acciones interactivas (preguntar al usuario, proponer planes).

#### Perfiles de primera clase (Hito 15)

El frontmatter admite dos claves más, y un perfil deja de ser solo «un subagente que el modelo decide lanzar»:

```markdown
---
description: Read-only exploration of the codebase; returns a summary with path:line citations.
mode: subagent        # subagent (default) | primary | all
allowedTools: [read_file, glob, grep]
---
```

- **`description`** alimenta el bloque `# Agent profiles` del system prompt del agente principal: una tabla `perfil → cuándo usarlo` (como el índice `# Skills`), con tope de 30 filas, una línea por descripción, `|` escapado y tope de 160 caracteres. Sin `description` se usa la primera línea del cuerpo. Va **siempre inline**, también con `prompt.guides: 'pointers'`; `# Work routing` ya no lista nombres, así que el cuerpo de `work-routing.md` no cambia al añadir perfiles.
- **`mode`** decide cómo se puede usar. `subagent` (default: es lo que eran todos los perfiles antes) solo se delega; `primary` solo actúa como agente principal; `all`, ambas cosas. Un `delegate_task` del modelo hacia un perfil `primary` es un `tool_error` recuperable distinto de «perfil inexistente».
- **Nombres**: `^[a-z0-9][a-z0-9._-]*$` (sin mayúsculas: Windows y macOS no distinguen `Code.md` de `code.md`); `off` y `default` están reservados para `/agent`.
- **Inválidos**: un fichero rechazado (frontmatter, nombre) queda registrado con su error y se muestra en `/agents`. Un override inválido de mayor prioridad **enmascara** al perfil homónimo de menor prioridad en vez de caer en silencio al global.

**Invocación directa** (`@perfil tarea` en el chat, `stratum run --delegate <perfil>`): `StratumAgent.runDelegate` ejecuta el subagente sin pasar por el LLM principal, con la misma maquinaria que un `delegate_task` — la ejecución se extrajo de `ReactLoop.runDelegations` a `executeDelegations` (`agent/delegation.ts`): semáforo, eventos `subagent_*`, mutex de confirmaciones, persistencia y detección de conflictos. En el historial deja `user(@perfil tarea) → assistant(tool_calls: delegate_task) → tool(<subagent_result>) → assistant([@perfil] resumen)`: el par sintético es el formato que exige el provider, y el `assistant` final evita un `tool` seguido de `user` en plantillas estrictas y conserva el resumen al reanudar. El par se cierra en un `finally` aunque el consumidor abandone el generador. Los tokens reportados por los subagentes se suman ahora al total de la sesión, también en las delegaciones del modelo.

**Agente principal** (`/agent <perfil>`, `/agent off`, `stratum run --agent <perfil>`): `setPrimaryProfile` recompone `messages[0]` con un bloque `# Active agent profile` antes de la memoria del proyecto, y el loop filtra el toolset con `{ allowedTools, controlTools: 'keep' }`. Las tools de control (`present_plan`, `update_plan`, `question`, `todo`, `test_evidence`) pasan aunque el perfil no las liste — sin ellas `/plan` no funcionaría bajo un perfil —; `delegate_task` no, porque delegar en `general` devolvería todas las tools a un perfil restringido. Decisiones y límites:
- `provider`/`model` del perfil **se ignoran** como agente principal (se avisa al activarlo). Un router con capa de perfil superpuesta a `/model`, `/provider` y el fallback es frágil; queda para otro hito.
- `destructivePolicy` del perfil solo **endurece** la de la sesión (`strictestPolicy`: `deny` > `ask` > `allow`). La misma regla se aplica ahora a los subagentes (`runSubagent`): antes la política del perfil sustituía a la del padre, y un perfil con `allow` convertía un `--deny-destructive` en `allow`. `budget` se ignora y se avisa al activar.
- El filtro de toolset se impone también **al ejecutar**, no solo en el schema: una tool que el perfil no permite (incluido un `delegate_task` oculto) es un `tool_error` recuperable aunque el modelo la invente.
- Un perfil principal sin `delegate_task` no recibe `# Agent profiles` ni `# Work routing`: le ordenarían llamar a una tool que no tiene.
- `executeDelegations` usa concurrencia estructurada: si se abandona el generador, aborta a los hijos y espera a que terminen antes de devolver el control.
- El perfil activo se persiste en `SessionContext.activeAgent`. `chat --resume` y `/sessions resume` lo reaplican recomponiendo el system prompt; si ya no se puede activar, vuelven al prompt base con un aviso en vez de dejar el bloque viejo. `/agent` se rechaza con un plan en curso, y `/init` con un perfil que no permite `write_file`.

#### Persistencia y reanudación

**Decisión (8A/8B): los subagentes NO se reanudan ni se reejecutan automáticamente. Un subagente interrumpido se marca `interrupted` y el control vuelve al padre, que debe verificar el estado antes de decidir si reintenta.**

> **Por qué NO reejecución automática (corrección).** La afirmación de que un subagente es "idempotente respecto a los ficheros que encuentra" es **falsa**: un subagente puede haber ejecutado comandos `bash`, escrito ficheros o provocado efectos externos (red, servicios) antes de la caída. Reejecutarlo a ciegas puede duplicar esos efectos. Por tanto:
>
> - Al detectar (en `resume`) un `delegate_task` cuya ejecución quedó a medias, su resultado persistido pasa a `status: 'interrupted'` con el `summary`/`filesChanged`/write-log que se alcanzaran a registrar.
> - El preámbulo de reanudación **no relanza el hijo**. Inyecta el resultado `interrupted` al padre e **instruye al padre a verificar el estado real** (releer ficheros, comprobar efectos) y **decidir explícitamente** si reintenta `delegate_task`, lo da por bueno, o pide al usuario. Mismo espíritu que la verificación del paso `in_progress` de un plan (§12.15), pero la decisión es del agente, no automática.

El resultado se persiste como referencia (no el transcript completo):

```
<projectRoot>/.stratum/
  subagents/
    sub_20260620_143022_abc.json    # SubagentResult (incl. status interrupted) + write-log (best-effort, write-temp+rename)
```

Patrón idéntico al de los planes (§12.15): escritura atómica, carpeta `.stratum/` auto-creada, degradación a memoria con `warning` si el FS falla. La reanudabilidad real *desde dentro* del subagente (continuar su loop donde quedó) queda **fuera de alcance** del Hito 8.

#### Archivos afectados (estimación)

```
src/tools/agent/delegate.ts   ← NUEVO: tool de control delegate_task (interceptada por el loop),
                              profile: z.string() + validación en runtime
src/agent/subagent.ts         ← NUEVO: SubagentTask/Budget/Result, runSubagent(), router PROPIO por hijo,
                              write-log de escrituras del hijo
src/agent/types.ts            ← +eventos subagent_started/progress/completed; +subagent_event (8C)
src/agent/harness.ts          ← ReactLoop: intercepción de delegate_task, instancia hijo, signal encadenado
src/agent/core.ts             ← orquestación; en 8C, semáforo (maxConcurrency) + Promise.allSettled
                              + mutex de confirmaciones y de memoria
src/tools/registry.ts         ← filtrado de toolset por perfil (generaliza isToolVisibleInMode)
src/agent/profiles.ts         ← NUEVO: ProfileLoader (descubre ~/.stratum/agents/ + .stratum/agents/,
                              parsea frontmatter+cuerpo, valida Zod, merge proyecto>global)
src/providers/router.ts       ← factory para instanciar un ProviderRouter por subagente (sin compartir estado)
src/config/schema.ts          ← +agents.{defaultProfile,maxConcurrency}  (los perfiles son ficheros)
src/logging/                  ← namespace agent.subagent
src/session/types.ts          ← +subagentRefs?: string[] (8B)
src/agent/subagent-store.ts   ← NUEVO (8B): persistencia best-effort de resultados (incl. status interrupted)
src/cli/ui/SubagentBlock.tsx  ← NUEVO (8A): bloque colapsable; <AgentTree> en 8C
```

#### Tests mínimos

- `subagent.test.ts` (8A): perfil resuelto filtra el toolset (un subagente `research` no ve `bash`/`edit_file`); profundidad = 1 *enforced* (el hijo no ve `delegate_task`); **perfil inexistente → `tool_error` recuperable** (no falla la validación del schema); `SubagentResult` se trunca al cap; contexto aislado (el hijo no recibe el historial del padre); **el hijo recibe su propia instancia de `ProviderRouter`** (un `switchProvider`/fallback del hijo no muta el router del padre).
- `delegate-flow.test.ts` (8A): `delegate_task` emite `subagent_started`→`subagent_completed`; un fallo del hijo se devuelve como tool result recuperable, no tumba al padre; cancelación del padre propaga al hijo (signal encadenado).
- 8B: `maxIterations`/`timeoutMs` agotados → `status:'budget_exceeded'` con resultado parcial; **`maxTokens` se ignora sin error cuando el backend no devuelve `usage`** (mock sin usage); confirmación destructiva del hijo (solo `bash` destructivo) burbujea al `onConfirmDestructive` del padre; **resume marca un hijo a medias como `interrupted` y NO lo reejecuta** (el padre recibe el estado para verificar); persistencia best-effort + degradación con `warning`.
- 8C (integración): N subagentes con `maxConcurrency>1` **respetan el semáforo** (nunca más de N activos); confirmaciones serializadas por mutex (nunca dos prompts a la vez); **colisión detectada vía intersección de write-logs** (incluida una escritura por `bash`) emite `warning`.

#### Decisiones (confirmadas 2026-06-20)

1. **Perfiles como ficheros sueltos** en `~/.stratum/agents/<name>.md` (global) y `<projectRoot>/.stratum/agents/<name>.md` (proyecto, prioritario), markdown + frontmatter, estilo subagentes de Claude Code. `.stratumrc.json` solo guarda `agents.{defaultProfile,maxConcurrency}`. ✅
2. **`context` como rutas de fichero:** el padre pasa paths, el subagente los relee con `read_file`. No infla la llamada ni duplica contexto. ✅
3. **Cap del resultado: ~30k chars** reutilizando `tools/truncate.ts` (cabeza 80% + cola 20%). Consistente con el resto de tool outputs, cero código nuevo. ✅

4. **Nombre de la tool: `delegate_task`** (confirmado). Expresa delegación **síncrona**; `spawn_agent` sugeriría ejecución asíncrona/fire-and-forget, que no es el modelo. ✅

#### Revisión incorporada (2026-06-20)

Correcciones aplicadas tras revisión de diseño: (1) reanudación con estado `interrupted` en vez de reejecución idempotente; (2) `profile: z.string()` + validación en runtime en vez de `z.enum`; (3) `ProviderRouter` propio por subagente; (4) aclarado que `ask` solo cubre el gate destructivo existente (hoy `bash`), sin política nueva de mutación de fichero; (5) `context` descrito como rutas compartidas mutables, no snapshot read-only; (6) detección de conflictos best-effort vía write-log alimentado por las tools; (7) concurrencia 8C acotada por semáforo + mutex; (8) evento `subagent_event` para anidar tool calls en el árbol 8C; (9) `maxTokens` best-effort (límites duros = `maxIterations`/`timeoutMs`).

---

### 12.17 — Ejecución unificada, auditoría universal y redacción de salidas (Hito 16)

**Decisión: una tool `exec` con un `target` como parámetro, sobre backends `IExecBackend`; guardas, auditoría y redacción en un único punto.** Origen: §2, §2.5, §8.2 y §11 de `CLI-DOC/Orientacion-Infraestructura.md`.

#### Target y esquema

```
target := local | ssh:<alias>          (container:, pod:, winrm: reservados → rechazo con mensaje)
exec   { target?, command, cwd?, pty?, stdin?, timeout?, maxBytes? }
```

El esquema es el de `ssh_exec` con `host` generalizado a `target`: ninguno de sus parámetros era específico de SSH. `bash` y `ssh_exec` se retiran **sin alias** (§11.1). La descripción de `exec` se **genera en el registro** con los targets de la config: la tool siempre existe (el target `local` siempre está disponible) y lo dinámico es la lista de targets.

#### Capacidades por backend

| | `local` | `ssh:<alias>` |
|---|---|---|
| `pty` | no — rechazo recuperable que nombra los targets que sí | sí |
| `maxBytes` | descarta el resto y **deja terminar** (default `tools.execMaxBytes`, 1 MiB) | mata el proceso remoto (§12.14) |
| Serialización | sí (`isSerialized`) | no |
| Directorio reportado | `cwd` efectivo | `requestedCwd` |

`pty` + `stdin` se rechaza siempre. Sin `stdin`, la entrada se cierra de inmediato (también con PTY). Precedencia de estados: `cancelled > timeout > truncated > exited`. El backend local usa `execa` con `buffer: false` (el buffer por defecto falla a partir de 100 MB) y, en Windows, `pwsh.exe -NoProfile -NonInteractive -Command` con un envoltorio que propaga `$LASTEXITCODE`: `pwsh -c` devuelve 1 ante cualquier fallo.

#### Preflight y resultado

`preflight` evalúa, en orden: sintaxis y existencia del target (recuperable) → capacidades (recuperable) → `commandVeto(command, guardedCommands, target)` de `tools/guards.ts` (no recuperable). La semántica de las capas 1–3 no depende todavía del target; la firma lo recibe para las políticas por entorno del hito siguiente.

| Situación | `ToolResult` |
|---|---|
| `exited` con exit 0 | `{ ok: true, output: <exec_result> }` |
| Ejecutó y falló (exit ≠ 0, `timeout`, `truncated`, `cancelled`) | `{ ok: false, error: <exec_result>, recoverable: true, countsAsFailure: false, executed: true }` |
| No arrancó / no conectó | `{ ok: false, recoverable: true }` (cuenta como fallo) |
| Mismatch de host key | `{ ok: false, recoverable: false }` |

`executed` viaja en el evento `tool_error` y mantiene el write-log de subagentes: un comando que escribe y luego falla sigue contando. La clave del write-log es canónica para todas las tools mutantes (`canonicalChangePath`): relativa al directorio del proceso en local y `ssh:<alias>:<ruta>` en remoto.

#### Auditoría

Todo intento real de ejecución (tras preflight y confirmación) escribe en `tools.auditLog` (default `~/.stratum/logs/exec-audit.jsonl`, rotación a 10 MB): `{ timestamp, sessionId?, target, host?, command, cwd?, requestedCwd?, status, exitCode, durationMs, truncated }`, con `status` ∈ `exited | truncated | timeout | cancelled | spawn_error | connect_error`. `command` se guarda redactado; `stdin` nunca. `ssh.auditLog` es alias obsoleto: el loader lo migra **dentro de cada capa** de config antes de fusionarlas, para respetar la precedencia proyecto > global.

#### Redacción de salidas

Núcleo **no desactivable** (`src/security/secrets.ts`, compartido con `logging/redact.ts`): bloque PEM de clave privada (también sin END), cabecera `Authorization`, `Bearer`, `sk-…` con dígito, `xox?-`, JWT y tokens de GitHub. Solo formatos con estructura reconocible, para no tachar hashes ni identificadores. Sustitución por `[redacted: <motivo>]`, **nunca eliminación** (§11.3). `tools.redaction.extraPatterns` solo añade **literales** (`{ value, reason }`, 4–512 caracteres, máximo 50): una regex de usuario no se puede validar contra ReDoS.

Fronteras: el `ToolDispatcher` redacta toda salida, error y rechazo **antes** de loguearlos y de truncar (un PEM cortado por el truncado dejaría de casar); el `ReactLoop` construye evento y mensaje `role: "tool"` desde el mismo texto redactado en todas sus rutas, incluidas las tools de control; `executeDelegations` redacta el `SubagentResult` en su único punto de nacimiento; la auditoría redacta el comando. El texto libre que escribe el modelo queda fuera de alcance.

#### Exit code en Windows — contrato best-effort (decisión del usuario)

`pwsh -Command` devuelve 1 ante cualquier fallo, así que el backend local lo envuelve. El orden de ejecución lo aporta un gancho `PostCommandLookupAction` que apunta `$Error.Count` al arrancar cada nativo; al terminar, si `$?` es falso y hubo errores de PowerShell después del último nativo → 1, si no → `$LASTEXITCODE`.

| Situación | Resultado |
|---|---|
| El último comando termina bien (`$?` verdadero) | **0 en todos los modos**, como en POSIX (`false; x=1` → 0): `cmd /c exit 6; $x = 1` → 0, también en el respaldo |
| Gancho instalado y sin reemplazar (FullLanguage) | Exacto, también dentro de bloques: `if ($true) { Get-Item x; cmd /c exit 7 }` → 7 |
| Sesión que arranca en `ConstrainedLanguage`, o comando que pone su propio `PostCommandLookupAction` | Respaldo **sin orden**: un error de PowerShell en la ejecución → 1; si no, `$LASTEXITCODE` |
| Tuberías | El gancho ve la resolución de comandos, previa a ejecutar la tubería: `cmd /c exit 7 \| Out-String` → 7, `Get-Item x \| cmd /c exit 7` → 1 |
| Llamada a una función | Semántica de `$?` de PowerShell: tras la función es `$true` → 0, igual que sin envoltorio |

Se descartó perseguir la exactitud en todos los modos: PowerShell no expone el orden de finalización de los nativos en `ConstrainedLanguage`, y los mecanismos probados escribían en stderr (`$PSNativeCommandUseErrorActionPreference`), no saltaban con nativos (breakpoint de variable), fallaban dentro de bloques (AST de la última sentencia) o hacían que el antivirus bloquease el spawn (comando en base64). El envoltorio nunca toca stdout/stderr.

#### Motivos de redacción seguros

Solo cuenta como marca ya aplicada un `[redacted: <motivo>]` con motivo canónico (los del núcleo o los de los extras activos): una tool no puede proteger un secreto escribiendo `[redacted: sk-…]`. Ningún motivo efectivo contiene un valor protegido: si el de una regla del núcleo (p. ej. `API key`) o el genérico de respaldo colisionan con un `value`, se sustituyen por un respaldo que no colisiona (`custom secret`, y si no `#1`, `#2`…). Un `reason` configurado no puede contener corchetes ni saltos de línea, ni ningún `value` protegido (el suyo o el de otra entrada), ni tener forma de secreto del núcleo; lo valida el schema y, para configs construidas a mano, el motivo inseguro se sustituye en tiempo de ejecución por `custom secret` y nunca se trata como canónico.

#### Fuera de alcance (hitos siguientes)

`environments`/blast radius, read-only mode, perfil de sesión, targets `container`/`pod`/`winrm`, tool `copy`, tools de diagnóstico y `diagnosis`.

---

### 12.18 — Entornos con blast radius, modo read-only y perfil de sesión (Hito 17)

**Decisión: las reglas de seguridad por entorno y el modo read-only se deciden sobre los *efectos* de cada tool call, en el `ToolDispatcher` y el `ReactLoop`, nunca dentro de una tool; el perfil de sesión es el `ToolsetFilter` de los subagentes aplicado a la sesión raíz.** Origen: §3, §5 y §10.5 de `CLI-DOC/Orientacion-Infraestructura.md`.

#### Efectos de una llamada

`callEffects(name, input)` (`tools/environments.ts`, puro) dice sobre qué targets actúa una llamada y si en cada uno **cambia** algo:

| Tool | Efectos |
|---|---|
| `read_file`, `glob`, `grep`, `list_directory` | `local`, solo lectura |
| `web_search`, `web_fetch`, `recall_decisions`, `read_skill` | ningún target, solo lectura |
| `write_file`, `edit_file` | `local`, muta |
| `store_decision` | muta (memoria), sin target |
| `exec` | su target; muta salvo que el comando sea read-only |
| `ssh_upload` / `ssh_download` | muta el remoto / muta `local` |
| cualquier otra (MCP, futuras) | desconocida → **muta** |

Un comando es read-only según `readOnlyCommandVerdict` (`tools/readonly-commands.ts`): **allowlist** por segmento (`;`, `&&`, `|`), con reglas de argumentos donde hacen falta (`git`, `kubectl`, `docker`, `systemctl`, `curl`, `sed`, `find`, `ip`, cmdlets `Get-*`/`Test-*`…). Se rechazan sin analizar la sustitución (`$(`, backtick, `<(`), la redirección a fichero (`2>&1` y `>/dev/null` son inocuas), los heredocs, `git -c` y los scriptblocks de PowerShell. Lo desconocido muta: el error en esa dirección obliga a buscar otro comando; el contrario rompería el modo read-only.

#### Entornos

```jsonc
"environments": {
  "prod":    { "match": ["ssh:prod-*"], "tier": "production", "requirePlan": true },
  "staging": { "match": ["ssh:stg-*"],  "tier": "staging" },
  "lab":     { "match": ["ssh:lab-*", "local"], "policy": "allow" },
  "audit":   { "match": ["ssh:audit-*"], "readOnly": true }
}
```

| Campo | Default | Semántica |
|---|---|---|
| `match` | — | Globs (`*`, `?`) sobre la etiqueta del target, sin distinguir mayúsculas. Varios candidatos → gana el `tier` más alto, y a igualdad la política más estricta |
| `tier` | `development` | Color del badge y defaults |
| `policy` | `confirm-always` en `production`, `ask` en el resto | Ver abajo |
| `requirePlan` | `false` | Nada cambia fuera de un plan aprobado |
| `readOnly` | `false` | Ningún cambio, nunca |
| `confirmation` | `typed` con `confirm-always`, `simple` en el resto | `typed`: aprobar exige teclear el alias del target |

**Las reglas solo afectan a llamadas que mutan.** Leer en producción nunca pide nada: así se investiga antes de proponer un plan. Con una llamada que muta varios targets manda la política más estricta. En Stratum Desktop (`ToolContext.workspace`) los entornos no aplican: el workspace es un sandbox propio.

| `policy` | Comportamiento en la fase de confirmación |
|---|---|
| `allow` | Sin confirmación, salvo sesión `deny` (`--deny-destructive`, CI) o `confirmAll` del host |
| `ask` | La de siempre: confirmación por patrón destructivo, guardas `confirm` y rutas sensibles |
| `confirm-always` | **Todo** cambio pregunta. No lo levantan `tools.confirmDestructive: false`, `--allow-destructive`, el allow-all de sesión ni un `!` sobre esa confirmación (vale solo para la llamada). Sin nadie que confirme → bloqueado |

`ConfirmRequest` gana `environment`, `forced` y `confirmPhrase`. Una UI que no sepa pedir la frase **deniega** (Stratum Desktop lo hace).

#### Orden de evaluación

1. Loop — filtro de toolset (perfil de sesión ∩ perfil de agente ∩ read-only).
2. Loop — modo plan: en Fase 1 pasan `PLAN_ALLOWLIST` **y `exec` con comando read-only** (`PLAN_READ_ONLY_CALL_TOOLS`); lo demás, `tool_error` recuperable con el motivo.
3. Loop — `requirePlan`: fuera de `execute` y sin `RunOptions.planApproved`, un cambio en ese entorno se rechaza. Con `onApprovePlan` disponible y modo `normal`, el turno **escala a modo plan** (una vez) y emite `warning` `plan_required:<entorno>`; sin gate (subagente, Desktop) solo rechaza y pide `/plan` o `run --plan`. Un hijo delegado durante la Fase 3 hereda `planApproved`.
4. Dispatcher — veto read-only (`readOnlyVeto`): sesión read-only o entorno `readOnly`. Inapelable como un `preflight` y antes de él; `countsAsFailure: false` (no consume reintentos). Si el clasificador lanza, falla cerrado solo en sesión read-only.
5. Dispatcher — `preflight` de la tool (capas 1–3 de las guardas).
6. Dispatcher — confirmación, con la regla de entorno (`environmentGate`).

`commandVeto` conserva el parámetro `target` sin usarlo: las reglas de entorno aplican también a transferencias y tools de fichero, así que su sitio es el dispatcher y no la tool `exec`.

#### Modo read-only

`--read-only` (`chat`, `run`), `/readonly [on|off]`, `StratumAgentOptions.readOnly`. `RunOptions.readOnly` → `ToolContext.readOnly`, y se hereda a los subagentes. Toolset visible: `READ_ONLY_SESSION_TOOLS` (`read_file`, `glob`, `list_directory`, `grep`, `web_search`, `web_fetch`, `recall_decisions`, `read_skill`, `exec`, `delegate_task`) más las de control. El system prompt gana `# Read-only mode`, que nombra lo que **sí** se puede hacer. Se persiste en la sesión (`SessionContext.readOnly`): `chat --resume` y `/sessions resume` nunca sacan de read-only. `/init` se rechaza en read-only.

#### Perfil de sesión

```jsonc
"session": {
  "profile": "auto",   // auto | code | infra | full | <propio>
  "profiles": { "ops": { "allowedTools": ["exec", "read_file", "mcp__*"], "hiddenTools": [] } }
}
```

| Perfil | Toolset |
|---|---|
| `code` | todas salvo `INFRA_TOOLS` (transferencias SSH, las cuatro lecturas de infraestructura y `diagnosis`) |
| `infra` | lectura, `exec`, web, memoria, `delegate_task`, `INFRA_TOOLS`, `mcp__*`; sin `write_file`/`edit_file` y con `test_evidence` oculta |
| `full` | todas |
| `auto` | `full` con infraestructura a la vista (inventario `ssh`, o `kubectl`/`docker`/`podman` en el PATH), `code` si no |

**Desviación de §10.5:** `auto` no resuelve a `infra` sino a `full`. Tener docker instalado es lo normal en un portátil de desarrollo, y quitarle `write_file` por eso rompería la sesión de código; la garantía que sí se mantiene es que quien no tiene infraestructura a la vista no ve sus tools.

Los perfiles de config sobrescriben a los integrados por nombre; `auto` está reservado. `allowedTools`/`hiddenTools` admiten globs. El filtro se compone por intersección con el del perfil de agente principal (`ToolsetFilter.also`, `composeToolsetFilters`); las tools de control pasan salvo que el perfil las oculte. Los bloques del prompt siguen al perfil: sin `test_evidence` visible no se inyecta `# Testing discipline` (tampoco como guía por puntero), y sin `delegate_task` no hay índice de perfiles ni work routing. `--profile`, `--infra`, `--code` (`chat`, `run`; excluyentes), `/profile [nombre]`; un nombre inválido en un flag es error de invocación, y en `StratumAgent` cae a `auto` con aviso. Se persiste lo **pedido** (`SessionContext.sessionProfile`), no lo resuelto: una sesión `auto` reanudada vuelve a detectar. Los subagentes no heredan el perfil de sesión (su toolset es el de su perfil); sí el modo read-only.

#### Contexto activo

`StratumAgent.getActiveContext()` = último target donde algo **se ejecutó** (`tool_result`, o `tool_error` con `executed`; también dentro de subagentes) y su entorno. Alimenta el badge `⬢ entorno target` de la barra (UI §4.1/§5.10), y `/env` lo lista junto con los entornos.

#### Fuera de alcance

Un contexto activo *declarado* por el usuario (kube-context, cuenta cloud: Hito 20), read-only por defecto al entrar en un entorno de producción sin `requirePlan`, y la clasificación read-only de tools MCP (hoy cuentan como mutantes).

### 12.19 — Jobs en segundo plano gestionados por el runtime

**Decisión: un comando largo que no debe bloquear el turno es un *job* del `JobManager` de la sesión —lanzado, vigilado y cerrado por Stratum—, nunca un proceso desligado desde el shell. `background` es un parámetro de `exec`, no una tool aparte, para que herede todas sus guardas por construcción.**

#### Modelo

```ts
interface BackgroundJob {
  id: string;                 // secuencial por sesión: "1", "2"…
  command: string;            // ya redactado
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  pid?: number;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  endReason?: 'exit' | 'timeout' | 'cancelled' | 'scope-closed' | 'session-closed' | 'spawn-error';
  owner: { sessionId?: string; scope: string };   // scope: 'main' | id del subagente
  stdoutBytes: number; stderrBytes: number;
  outputChars: number; droppedChars: number;
  outputRead: boolean;
}
```

Estado final: `exit` con código 0 → `completed`; `exit` con otro código, `timeout` o `spawn-error` → `failed`; el resto → `cancelled`. Un proceso que mata Stratum tiene `exitCode: null` (el código es un artefacto de la muerte).

#### Invariantes

1. **Mismas guardas.** `exec` con `background: true` recorre el mismo camino que sin él: veto read-only, `preflight` (hard-deny, comandos guardados, rutas sensibles), regla de entorno y confirmación destructiva. `callEffects` e `isDestructive` no leen `background`. `preflight` solo añade requisitos del modo: target `local`, `tools.jobs.enabled`, y un `JobManager` en la sesión.
2. **Dueño único.** Un proceso que sobrevive a su `exec` es un job. Desligarlo desde el shell (`&`, `nohup`, `setsid`, `disown`, `Start-Process`, `start`, `Start-Job`, `screen -dm`, `tmux new -d`) se veta en el target local (`shellDetach`, `block` por defecto, configurable como el resto de la capa 2).
3. **Árbol entero.** Cancelar (o vencer el tiempo máximo) cierra el árbol de procesos: en POSIX, SIGTERM al grupo, SIGKILL tras `KILL_GRACE_MS` y cierre forzado del job `SETTLE_GRACE_MS` después; en Windows, `taskkill /T /F` seguido de un barrido de descendientes (`sweepProcessDescendants`): `taskkill` recorre el árbol en un instante y, si el shell estaba lanzando a su hijo, lo deja huérfano; el barrido sigue `ParentProcessId` desde el pid del shell —aunque ya no exista— y termina lo que quede, contando solo procesos creados después del arranque del job. `cancel` y `shutdown` no resuelven hasta que ese cierre ha terminado (con un tope de 25 s). El gancho síncrono del `exit` hace el mismo barrido.
4. **Nada sobrevive a la sesión.** `closeExecRuntime()` cancela los jobs vivos (`session-closed`) antes de cerrar la auditoría, y un gancho en el `exit` del proceso mata de forma síncrona lo que quede. No hay persistencia, daemon ni reanudación. **`JobManager.shutdown()` es terminal:** el manager queda cerrado para siempre, un `start()` posterior rechaza con `JobManagerClosedError` sin crear nada ni volver a registrarse, y una segunda llamada devuelve el mismo cierre. Los `start()` en vuelo se esperan antes de cancelar, para que ningún proceso nazca sin dueño. Lo ya terminado sigue consultable.
5. **La salida se redacta al entrar.** Lo que se guarda ya pasó por `redactText`, por líneas completas y sin partir un bloque PEM abierto. De ahí salen la lectura del agente, la UI y la traza.
6. **Memoria acotada.** `tools.jobs.maxOutputChars` por job (se conserva la cola) y `maxTotalOutputChars` entre todos (se libera primero la de los jobs terminados). `maxRunning` jobs vivos y `maxRetained` terminados.
7. **Ownership.** Un scope solo accede a sus jobs; el principal, a todos los de la sesión; `tools.jobs.subagentAccess` amplía lo que puede un subagente. Un job ajeno responde como uno inexistente. Al terminar un subagente sus jobs vivos se cancelan (`scope-closed`).
8. **Un job que falla no es un error de la tool.** `exec` devolvió `ok` al lanzarlo; lo que pase después se cuenta en las métricas de jobs.

#### Lectura

`get_job_output { jobId, offset?, maxChars?, tail?, waitMs? }` devuelve `stdout`, `stderr`, `nextOffset`, `totalChars` y `finished`. El offset es absoluto sobre el registro común de los dos streams, así que basta un cursor; sin `offset` continúa donde ese scope lo dejó. **`stdout` y `stderr` se devuelven separados:** cada uno conserva su orden, pero el resultado no dice cómo se intercalaron entre sí (ni el registro interno refleja el orden de escritura del proceso: son dos pipes entregados por líneas). Quien necesite la secuencia exacta la une en el comando con `2>&1`. `maxChars` por defecto `readChars`, con tope `maxReadChars`; el corte se alinea a un salto de línea. Si lo pedido ya se descartó, se sirve desde lo primero que queda y se dice cuánto falta. `waitMs` (también en `get_job_status`) espera sin sondear, hasta `maxWaitMs`.

#### Notificación

Al pasar un job a un estado terminal:

- `JobManager.subscribe` avisa en el acto (UI; futuro despertador).
- El aviso al **agente** queda pendiente y `takeNotifications(scope)` lo entrega una sola vez. El `ReactLoop` la consulta antes de componer cada petición —el punto seguro— y anexa el texto al último mensaje `user` o `tool` del historial (`appendRuntimeNotice`), emitiendo `job_notice`:

  ```
  <background_jobs>
  Background job #12 (npm test) completed with exit code 0 after 38.2s.
  </background_jobs>
  ```

- No se crea un mensaje `user` (rompería la alternancia y desplazaría el ancla de §12.4) ni se toca el system prompt (invalidaría la caché de prefijo).
- **No se fuerza una llamada al modelo.** Un job que termina con el agente parado espera al siguiente turno.
- Si el dueño ya vio el final por una tool (`get_job_status`, `get_job_output`, `list_jobs`, `cancel_job`), no se le avisa.

#### Traza y auditoría

`TraceRuntimeEvent` `job`, con `meta.caps: ['jobs']`: `created`, `started` (pid), `ended` (estado, exit code, motivo, duración, bytes de cada stream, `outputRead`), `read`, `cancel`, `notified`. Sin la salida. `exec-audit.jsonl` añade `background`, `jobId` y `pid`, con un registro `background_started` y otro de cierre. Las métricas de tools no cambian.

#### Fuera de alcance

Persistencia tras reiniciar, daemon, jobs remotos por SSH, reanudación tras un crash, despertador automático del modelo y planificador.

### 12.20 — Runtime asíncrono: Runtime Inbox y steering del usuario

El usuario puede escribir mientras el agente trabaja. El mensaje **no cancela** el turno ni lanza una llamada al modelo: queda en la *Runtime Inbox* de la sesión y entra en el razonamiento del agente en su siguiente punto seguro, dentro del mismo turno. Cancelar sigue siendo otra cosa (Ctrl+C → `AbortSignal`) y nunca se infiere del texto.

#### La cola (`agent/inbox.ts`)

`RuntimeInbox`, una por `StratumAgent` (`agent.inbox`), sin persistencia. Eventos:

| Evento | Scope | Lo encola |
|---|---|---|
| `user-message` | siempre `main` | `StratumAgent.enqueueUserMessage(text)` |
| `job-completed` · `job-failed` · `job-cancelled` | el del dueño del job | la propia inbox, suscrita a `JobManager.subscribe` |

Invariantes:

- **FIFO** por orden de llegada, y cada evento se entrega **una sola vez** (`drain(scope)` lo saca de la cola).
- **Por scope**: un loop drena con su `jobScope`. Los mensajes del usuario son del principal; un subagente solo ve los finales de sus propios jobs, y al terminar se cierra su scope (`closeScope`: lo pendiente se descarta).
- **Encolar no hace nada más**: ni aborta la tool o el stream en curso, ni llama al modelo.
- `enqueueUserMessage` devuelve un resultado con `status`, y **solo `accepted` guarda algo**: `not-accepting` (no hay turno que pueda incorporar el mensaje; quien llama abre entonces un turno normal), `empty` y `too-large`. Un mensaje de más de `MAX_STEERING_CHARS` (8 000) **no se recorta ni se encola en parte** —a una instrucción sin su final le puede faltar justo la restricción—: se rechaza entero, la traza anota un `drop` `too-large` con su tamaño y decide quien llama; no se abre ninguna llamada al modelo. Sin turno activo no se mira el tamaño: como turno normal no tiene ese tope. Sin inbox (`RunOptions.inbox` ausente: un `ReactLoop` suelto) el comportamiento es el anterior a este hito.
- No hay hilos: «llegar mientras el loop trabaja» es un callback entre dos `await`. Lo que evita perder un mensaje es que comprobar-y-cerrar sea **una operación síncrona** (`sealIfIdle`).

Los jobs siguen siendo del `JobManager` (`subscribe`, ownership y `takeNotifications` no cambian). La inbox apunta *cuándo* terminó cada uno, para ordenarlo con los mensajes, y al drenar pregunta al manager si su dueño aún no lo sabe (`claimNotification`): un job que el agente ya vio con una tool sale de la cola sin contarse.

#### Puntos seguros del loop

| # | Punto | Qué hace |
|---|---|---|
| 1 | **Antes de componer cada petición** (inicio de iteración, tras la compresión) | **Entrega**: `drain(scope)` y un único bloque `<runtime_updates>` con todo lo que llegó desde la petición anterior, en orden. |
| 2 | **Antes del dispatch** (stream terminado, tool calls listas) | Si hay steering pendiente, **no se ejecuta nada del lote**: cada tool call recibe `Not executed: the user sent a new message…` y el loop pasa a la iteración siguiente, que entrega el mensaje (punto 1). Solo el principal. |
| 3 | **Antes de `done(stop)`** | `sealIfIdle()`: con steering pendiente el turno **no termina** y sigue con otra iteración; sin él, la inbox deja de aceptar steering en esa misma llamada. |
| 4 | Tras un lote de tools, tras los subagentes, antes de la siguiente iteración | No entregan por su cuenta: desembocan en el punto 1, el único desde el que algo puede llegar al modelo. Así, lo que llega antes de la misma petición viaja junto. |

Una tool en ejecución nunca se interrumpe para aplicar steering, y un stream en curso tampoco: se deja terminar la respuesta y se aplica el punto 2 o el 3.

La regla del punto 2 es única a propósito —tampoco corren las lecturas, las tools de control ni las delegaciones del lote—: cuesta una llamada más y a cambio ninguna acción generada sin conocer el mensaje sale adelante. Va **antes** de guardas, confirmaciones y políticas de entorno, que no cambian. En la traza es un `veto` con `source: 'steering'`; no cuenta como `toolErrors` ni como `policyBlocks`.

Un job que termina **no** retiene el turno ni fuerza una llamada: solo el steering del usuario lo hace.

#### Cómo entra en el contexto

```
<runtime_updates>
Runtime updates since your previous model call, oldest first. The user messages below were sent while you were already working on the request above: they are newer than it, they are not part of the original request, and where they conflict with it they take precedence. …
1. User: no toques OAuth
2. Background job #3 (npm test) failed (exit 1) after 38.2s. …
</runtime_updates>
```

- Se **anexa al último `user` o `tool`** (`appendRuntimeNotice`): no es un `user` nuevo, no toca el system prompt y no reescribe nada que el modelo ya hubiera visto, así que ni rompe la alternancia ni invalida el prefijo de caché. La petición original queda literal: «revisa auth» + un aviso posterior no es «revisa auth y no toques OAuth».
- Tras una respuesta sin tools (punto 3) no hay dónde anexar: el bloque es un `user` propio. `ContextManager` no lo toma por la tarea —un `user` que empieza por `<runtime_updates>` ni es el ancla de compresión ni cuenta como que la cola ya la contiene— y la traza registra de él solo el tamaño.
- Varios mensajes antes del mismo punto seguro van juntos y numerados: una llamada por lote, no por mensaje.
- **Encuadre**: el texto de un mensaje no puede romper el bloque. `escapeRuntimeUpdatesText` cambia a `&lt;` el `<` de un `<runtime_updates` o `</runtime_updates` que venga dentro (sin distinguir mayúsculas y tolerando espacios), y **solo eso**: otras etiquetas, `&` o código van tal cual, porque se protege la serialización, no se sanea la instrucción. Es reversible (`unescapeRuntimeUpdatesText`; un `&lt;runtime_updates` ya escrito así gana un `amp;`). Cada línea de continuación va sangrada bajo su número, conservando el salto de línea original, así que ninguna línea del usuario empieza en la columna 0 ni puede pasar por otro ítem o por el cierre. La línea de un job (que lleva su comando) pasa por el mismo escape.

#### Turno cortado

El steering que un turno cancelado, con error o agotado no llegó a entregar sigue en la inbox. `StratumAgent.run` lo recoge al abrir el turno siguiente y lo pone **delante** de la petición nueva (`formatUndeliveredUserMessages` + `pushUserInput`), diciendo que es anterior a ella. `/clear` y cargar otra sesión lo descartan.

#### Traza y métricas

`TraceRuntimeEvent` `inbox` (`meta.caps: ['inbox']`): `enqueue`, `consume` (`waitMs`, `batch`, `late` si se entregó al abrir el turno siguiente) y `drop` (`history-cleared`, `scope-closed`, `already-known`, y `too-large` —con `chars`— para un mensaje rechazado por grande, que nunca llegó a encolarse). De un mensaje del usuario se guarda `id`, `scope` y `chars`, **nunca el texto**. Métricas: `runtimeUpdatesReceived`, `runtimeUpdatesConsumed`, `userSteeringMessages`, `steeringBatches`, `steeringLatencyMs`, `toolBatchesInvalidatedBySteering`; informativas, `eval compare` no las juzga.

#### Fuera de alcance

Prioridades o clasificación de mensajes (todo mensaje es steering), interrupción de streams o de tools, despertador automático del modelo, persistencia de la cola, steering dirigido a un subagente, varios usuarios e inbox remota. En Stratum Desktop el canal no lleva todavía la trama de steering.

### 12.21 — Pausa cooperativa del run

Un run se puede **pausar** y **reanudar** (Stratum Dot, M5; protocolo en `docs/protocol.md` §16). Pausar no cancela ni congela nada: a partir de un punto seguro, el runtime no **empieza** trabajo nuevo del agente. Lo que ya estaba en marcha —una llamada al modelo, una tool, un job— termina.

#### Controlador

`PauseController` (`agent/pause.ts`, sin imports), uno por `StratumAgent` (`agent.pause`) y **el único**: lo consultan el loop del agente, los de sus subagentes y el dispatcher.

| Estado | Significado |
|---|---|
| `idle` | No hay turno. `requestPause()` y `resume()` contestan `not-running` |
| `running` | Hay turno (`begin()` al abrirlo) |
| `pause-requested` | Pausa pedida; todavía hay trabajo en curso |
| `paused` | Todos los loops que podrían empezar algo esperan en un punto seguro |

Invariantes:

- **Pedir no es alcanzar.** `paused` se alcanza, no se asigna: cada loop se registra (`enter()`), el que espera a sus subagentes se aparta (`park()`), y el estado pasa a `paused` cuando el número de esperas iguala al de loops que cuentan.
- **La pausa es del turno.** `end()` (en el `finally` de `StratumAgent.observed`) vuelve a `idle` y suelta toda espera. El turno siguiente empieza sin pausa. Quien abandona un turno en pausa tiene que **abortar su señal**: el `return()` de un generador que espera en un punto seguro no progresa hasta que la espera se suelta (`SessionHost.dispose()` y `cancel()` lo hacen).
- **Cancelar siempre gana.** `waitAtSafePoint(signal)` resuelve al reanudar, al abortarse la señal o al terminar el turno; nunca rechaza. El controlador no aborta nada: `pause ≠ cancel`.
- **Idempotente.** `requestPause()`: `requested` · `already-requested` · `already-paused` · `not-running`. `resume()`: `resumed` (también sobre una pausa solo pedida, que se retira) · `not-paused` · `not-running`.

#### Puntos seguros

1. **Antes de cada petición al modelo** (`ReactLoop`, al principio de la iteración, antes de la compresión de §12.4, que es otra llamada). Lo que llegue a la inbox durante la espera se entrega al continuar, en esa misma iteración.
2. **Antes del dispatch** (`ReactLoop`, tras guardar el `assistant` y los errores de parseo). Va **antes** del punto seguro de steering de §12.20: con un mensaje del usuario llegado en pausa, el lote se descarta al reanudar y el modelo decide de nuevo.
3. **Entre confirmar y ejecutar** (`ToolDispatcher.dispatch`, `ToolContext.pause`): una aprobación resuelta con la pausa pedida no levanta la pausa; lo aprobado se ejecuta al reanudar, una vez. **Excepción**: si durante esa pausa llegó un mensaje del usuario (`ToolContext.supersededBySteering`), las llamadas aprobadas y aún no ejecutadas reciben `SUPERSEDED_BY_STEERING` (`veto` con `source: 'steering'`, `countsAsFailure: false`) y no se ejecutan — la misma regla que §12.20 aplica a un lote antes del dispatch. La confirmación queda registrada como aprobada. Fuera de una pausa, el steering que llega con una confirmación abierta no descarta nada: eso no cambia.
   Dentro de un lote ya en ejecución no hay más puntos: las llamadas serializadas de un mismo `dispatch` se completan todas, y el estado se queda en `pause-requested` hasta que acaban.
4. **Antes del resto del lote y de lanzar un subagente.** En el `ReactLoop`, tras las tools despachadas y antes de delegar o de abrir el gate de preguntas o de plan; y en `executeDelegations`, tras adquirir el semáforo y antes de `subagent_started`. Desde que adquiere el semáforo, el hijo cuenta para `paused` (su unidad se aparta cuando arranca su propio loop).

**Steering llegado en pausa.** Si en la pausa del punto 3 o del punto 4 del loop hay un mensaje del usuario pendiente, **nada de lo que quedaba del lote empieza**: tools aprobadas, delegaciones, preguntas y plan reciben `SUPERSEDED_BY_STEERING` y el loop pasa a la siguiente iteración, que entrega el mensaje. Lo que ya había terminado conserva su resultado. Es la regla de §12.20 («con steering pendiente no se ejecuta nada del lote») extendida a los puntos de pausa de dentro del lote. `todo` y `update_plan`, que se aplican antes del dispatch y solo anotan estado, no se deshacen.

Cancelado en el punto 2, cada llamada ya anunciada con `tool_call_ready` recibe su `tool_error` (`CANCELLED_BY_USER`) antes del `done(cancelled)`: la pausa puede durar indefinidamente y el stream no puede dejar una tool abierta en un turno cerrado (§12.1). `closeDanglingToolCalls` (§12.12) sigue siendo la red del historial. Si la respuesta en curso no trae tools ni hay steering pendiente, el turno termina con `done(stop)`: no quedaba nada por empezar.

#### Lo que no cambia

- Ningún `AgentEvent` nuevo: la pausa se observa con `PauseController.subscribe` (lo hace el `SessionPublisher`).
- El historial: un turno pausado y reanudado deja las mismas peticiones, eventos y mensajes que sin pausa.
- Guardas, confirmaciones y políticas de entorno. Los jobs en segundo plano siguen corriendo.
- El presupuesto de tiempo de un subagente (`pausableTimeout`) no corre en `paused`; sí con la pausa solo pedida.

#### Traza

`TraceRuntimeEvent` `pause` (`meta.caps: ['pause']`): `requested`, `paused` y `resumed`, los dos últimos con `waitMs` desde que se pidió. Un turno cancelado en pausa no deja `resumed`: su pausa la cierra el `turn_end`.

### 12.22 — Conversación publicada de una sesión

Una sesión se puede **conversar desde otro proceso** (Stratum Dot, M7; protocolo en `docs/protocol.md` §13.7, cliente en `docs/dot.md` §12): un cliente abre una sesión alojada en `stratumd` (`sessions.open`) y cada mensaje suyo es un run de esa sesión (`runs.start`). El runtime no cambia: la sesión se monta con `SessionHost.create`, el turno es `host.run()` y sigue habiendo un run a la vez (`BUSY` con uno en curso, también en pausa; para un run en marcha existe el steering de §12.20).

#### La conversación es una función de los eventos

Lo que un cliente necesita para pintar el chat va en la foto de la sesión: `ProtocolSessionSnapshot.messages` y `messagesTruncated`. No es el historial del agente (`messages` de §12.4, que se comprime y lleva resultados de tools) ni la traza: es una vista para una persona.

| Entrada | Sale de | Lleva |
|---|---|---|
| `user` | `run.started` | `run.input` (recortado a 2 000 caracteres; `inputTruncated` si era más largo) |
| `assistant` | `message.completed` del agente principal | El bloque de texto cerrado |
| `tool` | `tool.started`, y cambia con `tool.completed` / `tool.failed` / `tool.blocked` | `callId`, `name`, la `description` ya redactada, `target`, `state` |
| `outcome` | `run.failed` / `run.cancelled` | Cómo acabó un turno que no terminó bien |

`applyTranscriptEvent` (`protocol/transcript.ts`, puro y sin imports del runtime) es **la única implementación**: `SessionPublisher.state()` la aplica en el mismo paso síncrono que numera cada evento, y `applySessionEvent` la aplica al reducir. La foto en `seq = N` y los eventos hasta `N` dan la misma conversación por construcción, no por mantener dos reductores iguales. Un campo nuevo de la conversación se añade ahí y en ningún otro sitio.

#### Invariantes

- **Los fragmentos no son la conversación.** `text_delta` va a `partial` y viaja como `message.delta`, volátil; un bloque solo entra en `messages` cuando lo cierra un `message.completed`, que lo trae entero. El publicador cierra el bloque abierto al empezar una tool (`tool_call_start`), al entregarse steering (`runtime_updates`: lo entregado abre otra petición al modelo) y al terminar el turno.
- **Acotada y explícita** (`TRANSCRIPT_LIMITS`): 200 entradas, 12 000 caracteres por mensaje, 300 por descripción de tool, 150 000 en total. Lo más antiguo se descarta primero y `messagesTruncated` lo dice; un texto recortado lleva `truncated`. Una foto sigue cabiendo en una trama.
- **Solo el agente principal.** El texto y las tools de un subagente no entran (van por `subagent.*` y sus propios eventos).
- **Sin datos nuevos del runtime.** Todo sale de eventos que ya se publicaban; el razonamiento, la salida de las tools y el texto de un mensaje de steering siguen sin viajar.
- **No se persiste.** Vive en el publicador mientras vive la sesión: una sesión del daemon y su conversación mueren con el daemon. Reanudar una sesión guardada desde el daemon sigue sin existir.

#### Quién puede y con qué entorno

`sessions.open` y `runs.start` exigen la capacidad `control` (§5 del protocolo); no hay una capacidad nueva. El `cwd` es opcional —ausente, el *home* del usuario del daemon— y **lo valida el daemon**: absoluto, existente, directorio y accesible. El entorno de la sesión es la copia del entorno del daemon tomada al arrancar (`SessionEnv`, M0): `sessions.open.env` sigue reservado y sin usar, y un cliente no puede pasar variables. `agents.list` y `models.list` dan a un cliente lo que puede elegir al abrir —nombres de perfil, alias de provider, ids de modelo y cuál es el de por defecto— sin la configuración: ni `baseUrl`, ni claves, ni el prompt de un perfil.

### 12.23 — Resolver desde un cliente de escritorio: autoridad separada del webview

Stratum Dot resuelve aprobaciones, preguntas y planes de cualquier sesión (M8; cliente en `docs/dot.md` §13, protocolo en `docs/protocol.md` §15). El runtime no cambia: la decisión llega a `PendingInteractions` por el `ApprovalCenter` del daemon, como la de `stratum approvals`, y gana la primera respuesta válida.

```text
webview = UI no confiable    lado nativo = frontera de autoridad    stratumd = árbitro    SessionHost = runtime
```

#### Invariantes

- **Dos conexiones.** La principal de un cliente de escritorio es `operator` y no aprueba; la autoridad de aprobar es otra conexión, con el rol `approver` y solo los métodos de resolver (dos listas cerradas de métodos, una por conexión). Se abre bajo demanda, se da por buena solo si el servidor concede `approve`, caduca, se bloquea a mano, se suelta al cerrar el cliente y nunca reconecta sola: tras perderla o con otro daemon, hay que acreditarse otra vez.
- **La clave no llega al webview.** Se teclea en una ventana propia del cliente (otro origen, sin IPC) que la entrega al lado nativo; allí vive lo que dura el `core.hello` y se borra. Nunca se persiste ni se registra, y los errores de acreditación son genéricos. El webview pide **qué** resolver y solo ve el estado de la autoridad.
- **Una solicitud es de su sesión.** El cliente envía la sesión con cada resolución (`sessionId`); con otra, `NOT_FOUND`, sin resolver ni revelar nada.
- **Sin optimismo ni reintentos.** Lo pendiente sale de la foto de cada sesión; una resolución aceptada no marca nada; sin respuesta, el resultado es desconocido y no se reenvía.
- **M4 y M5 intactos.** Aprobar no reanuda una pausa; el steering llegado durante la pausa descarta lo aprobado; `allow-all` es de una sesión y nunca vale para lo forzado ni con frase; sin `approver.json` no se resuelve en remoto, y el cliente nunca crea una clave.
- **Lo que no se afirma**: aislamiento frente a procesos del mismo usuario del sistema (Q2 sigue abierta; `docs/dot.md` §13.8 y §14.3).

### 12.24 — Endurecimiento de la autoridad de aprobar y del IPC (M9)

Stratum Dot (M9; `docs/dot.md` §14, protocolo en `docs/protocol.md` §4, §13.1 y §15.3). Sin capacidades nuevas ni cambios de contrato: lo que M8 dejó dicho como abierto.

```text
webview pide  →  lado nativo comprueba (broker + solicitud + sesión, con el daemon)  →  la persona confirma (nativo)  →  stratumd arbitra
```

#### Invariantes

- **Pedir no es resolver.** Aprobar, `allow-all`, responder preguntas y aprobar un plan solo salen tras una confirmación en una superficie nativa que el webview no controla (otra ventana, otro origen, sin IPC). Lo que enseña sale del daemon (`approvals.list`, `sessions.get`), nunca del webview; la frase de una confirmación con nombre se teclea allí. Nunca se confirma sola: foco en *Cancel*, Enter no confirma, armada tras un momento, una a la vez.
- **El tipo lo impone.** El broker solo envía lo sensible con una `ConfirmedAction`, que solo crea la puerta de confirmación y que vale para el desbloqueo (época) en que se pidió. Lo negativo (denegar, omitir, rechazar) va directo, a propósito: es lo que hace el runtime cuando nadie contesta.
- **Una confirmación caduca** por plazo, bloqueo o cambio de desbloqueo, daemon distinto o perdido, solicitud resuelta en otro sitio, sesión que se va y cierre del cliente; caducada no envía nada. Antes de entregarla se vuelve a preguntar al daemon; el árbitro sigue siendo él.
- **Credenciales solo al daemon del endpoint.** Antes de enviar el token —o la clave— el cliente pregunta al sistema quién atiende el canal (usuario y pid) y se niega si no es el proceso que publicó el endpoint; sin respuesta del sistema, la clave no sale.
- **Carpeta, endpoint y socket privados.** El daemon no arranca si su carpeta es un enlace o, en POSIX, no es privada; deja el socket en `0600` antes de publicar. El cliente lee el endpoint sin seguir enlaces y comprueba dueño y permisos de lo abierto.
- **Colas acotadas.** Lo que espera respuesta va por colas con tope y, llenas, se rechaza sin enviar; lo que no puede perderse (bloquear, cerrar, el estado de la conexión) no ocupa cola.
- **Lo que no se afirma**, por separado: qué protege M9, qué verifica el sistema operativo (en el cliente, usuario y pid del servidor del canal; en el daemon, solo los permisos del socket en POSIX y nada en Windows) y qué sigue en el mismo dominio de confianza (cualquier proceso del mismo usuario, y root): `docs/dot.md` §14.3.

### 12.25 — Continuidad de sesión: traspasar una sesión viva al daemon (M10)

Una sesión viva de `stratum chat` puede pasar a alojarse en `stratumd` **sin cambiar de `sessionId` ni perder contexto**, y cualquier cliente autorizado vuelve a ella (protocolo en `docs/protocol.md` §18; Dot en `docs/dot.md` §15). Es continuidad, no persistencia: tras reiniciar el daemon la sesión no se recupera.

```text
peer-hosted (época N) ── /detach · stratum detach · sessions.detach ──▶ daemon-hosted (época N+1)
        el par: puerta de turnos cerrada → publica hasta su seq → entrega su contexto → vallado
```

#### Invariantes

- **Un solo anfitrión autoritativo.** Antes del commit solo puede ejecutar el par (con la puerta de turnos cerrada: `SessionOwnership`); después, solo el daemon. El commit es un paso síncrono en el daemon; un fallo antes de él desmonta lo montado sin haber publicado nada y deja la sesión en el par.
- **Traspaso, no reconstrucción.** Ni `sessions.close` ni `sessions.open`: el daemon monta un `SessionHost` con **el mismo id** y el contexto entregado, y su `SessionPublisher` **continúa** desde la foto que ya tenía (`continueFrom`): el cambio de anfitrión es un único `session.updated` en el `seq` siguiente.
- **Vallado por época.** El daemon da una `epoch` a cada anfitrión par y la exige en cada `host.publish`; tras el traspaso, el anfitrión anterior queda rechazado (`STALE_STATE`, `stale-epoch` / `handed-off`) aunque su conexión siga abierta.
- **Qué se traspasa**: un DTO explícito y versionado (`ProtocolHandoffContext`, `HANDOFF_FORMAT`) con el historial del agente (system prompt incluido) y los ajustes de la sesión (provider y modelo por nombre, perfil principal, read-only, perfil de sesión, plan, contadores; tokens solo si se reportaron). El agente lo rehidrata por el camino de una sesión reanudada (`StratumAgentOptions.initialMessages`, `activeAgent`, `usage`): lista de tareas y evidencia de TDD salen del historial. **Nunca**: entorno del terminal, config, claves, autoridad de aprobar, política destructiva, procesos, sockets, SSH o MCP. Eso no significa que «ningún secreto viaje»: el historial va **completo y tal cual**, así que un dato sensible que ya esté en el contexto del modelo (escrito por el usuario, repetido por el modelo o en una salida de tool que la redacción del núcleo no reconoció) viaja con él al daemon, por el canal privado y sin publicarse ni registrarse. El traspaso no borra contexto.
- **Solo en reposo.** No se finge migrar trabajo en vuelo: un turno (también en pausa o esperando a una persona), un job vivo, un aviso o mensaje que el agente aún no ha visto o trabajo auxiliar en vuelo (`StratumAgent.hasBackgroundWork`) lo impiden (`BUSY` / `NOT_TRANSFERABLE`). Lo pendiente nunca se mueve ni se resuelve solo.
- **Entorno**: la sesión traspasada usa el del daemon (como `sessions.open`); si no puede montarse con él, el traspaso se rechaza (`startup`). No se copia ninguna variable de la terminal.
- **Resultado desconocido**: no se reintenta un commit; el par pregunta volviendo a registrarse (vallada → del daemon; registrada → sigue siendo suya). Un daemon que ya no existe no puede alojarla.
- **Adjuntarse no es un método.** `stratum attach` es un cliente: sigue la sesión (`events.subscribe`) y la conduce con `runs.*`; no aloja nada y salir no la cambia.

`chat --daemon` y `run --background` abren la sesión en el daemon antes del primer turno. Cerrar la CLI no cancela ese turno. `/desktop` es el mismo traspaso en reposo que `/detach`. Desktop identifica la sesión de código por su agente y conserva el origen `cli`.

### 12.26 — Clientes hermanos y el agente embebido `assistant` (M12)

Stratum Desktop deja de ser un runtime aislado y pasa a ser un **cliente** de `stratumd`, como la CLI y Stratum Dot (decisión normativa en `docs/STRATUM_CLIENT_ARCHITECTURE.md`; protocolo en `docs/protocol.md` §20). Regla: `interfaz ≠ runtime ≠ autoridad` y `cliente pide → stratumd arbitra → SessionHost ejecuta`.

#### Invariantes

- **Un runtime.** Solo `SessionHost` monta agentes. El modo Chat de Desktop es el agente embebido `assistant`: `SessionHostOptions.preset = 'assistant'` fija, al montar, el prompt, un registry solo con sus tools (nunca `exec`, sin MCP, skills ni perfiles), los ficheros confinados al `cwd` (`inputs/` de solo lectura; escritura en `outputs/` y `scratch/`) y una memoria de decisiones propia (`~/.stratum/assistant/memory/`, copiada una vez de la de Desktop). Lo pide un cliente con `sessions.open { agent: 'assistant', cwd }`; no se cambia después (`setAgent` → `INVALID_PARAMS`), y se conserva al traspasar y al recuperar.
- **El asistente necesita su propio directorio.** Lee todo lo que hay bajo su `cwd`: es obligatorio y no puede ser el home, un ancestro suyo ni la raíz de una unidad (falla cerrado).
- **Origen no es autoridad.** `ProtocolSession.origin` dice desde qué cliente se inició una sesión; nada que decida permisos, aprobaciones o guardas lo lee.
- **Un estado autoritativo.** Desktop no guarda sesiones, runs, conversación, aprobaciones ni memoria: los pinta desde la foto de conjunto, la foto de la sesión que mira y `sessions.history`, reducidos con las funciones del contrato (`applyOverviewEvent`, `followSession`). Una petición se ve **cuando el daemon la publica**; una mutación sin respuesta no se repite.
- **Cerrar un cliente no cierra nada.** Ni el daemon, ni sesiones, ni runs.
- **Lo antiguo, una vez.** `stratum desktop import` traspasa las conversaciones de Desktop D1–D7 por el camino de §12.25; lo importado se redacta antes de publicarse.

### 12.27 — Observación y diagnóstico de incidentes (Hitos 18 y 19)

#### Contrato de observación

Las herramientas de infraestructura se ofrecen al agente de código según §12.18. El perfil
`code` las oculta. La detección de infraestructura activa el perfil `full` en `auto`.
Elegir explícitamente `infra` o `full` también sirve en un equipo sin inventario ni Docker.
Los agentes embebidos y los espacios confinados quedan fuera. Las lecturas pueden ir en
paralelo, incluso en modo plan y en solo lectura. El destino común `target` admite `local`
(por defecto) o `ssh:<alias>` del inventario. Nunca se sustituye un destino remoto por el local.

| Herramienta | Entradas además de `target` | Resultado |
|---|---|---|
| `sys_inspect` | `sections?` (recursos, discos, procesos, escuchas), `limit?` | SO, tiempo encendido, CPU, carga, memoria, discos e inodos, procesos por CPU y RSS y sockets en escucha |
| `net_probe` | `operation` (dns, tcp, tls, http, trace), `host?`, `port?`, `record?`, `server?`, `url?`, `timeoutMs?` | Una comprobación de un servicio. Registros DNS, conexión TCP, cadena y validación TLS, tiempos de HEAD sin redirecciones o saltos de la ruta |
| `service_status` | `service` | Estado común, estado del gestor, PID y datos disponibles de systemd, Windows Services o launchd |
| `log_query` | `source?` (system o file), `service?`, `path?`, `minutes?`, `severity?`, `limit?`, `rotations?` | Journal, Event Log, registro unificado o ficheros de log y sus rotaciones. Ventana relativa al destino y agrupación con contador antes de recortar |

El resultado es JSON acotado con destino y fecha. Un dato ausente se señala con `null` o
un aviso. Una conexión rechazada, un certificado vencido o un servicio caído son observaciones.
Una lectura imposible, cancelada o vetada no acredita nada. Los parámetros no admiten comandos,
cabeceras, credenciales ni listas de destinos. Las consultas nativas y las órdenes fijas se
auditan sin las respuestas. Se respetan las guardas de rutas, los límites del backend, la
redacción previa al truncado, `confirmAll` y la comprobación de clave SSH de §12.14 y §12.17.

#### Contrato de `diagnosis`

- Registro de sesión en serie. Cada acción se valida antes de cambiar el estado. Un rechazo
  se devuelve como `tool_error` recuperable y deja intactos el registro y el informe.
- `symptom` abre el incidente. `hypothesis` plantea una explicación comprobable, declara el lector
  previsto en `check` y recibe un identificador H. `observe` relaciona la hipótesis con una
  referencia E que emitió el runtime para una lectura real
  del mismo incidente. La procedencia, el destino y el extracto los aporta el runtime antes
  de cualquier anotación de plugins. No se admiten salidas inventadas, comandos mutantes,
  trabajos en segundo plano, lecturas denegadas ni datos de otra sesión.
- `confirm` y `refute` requieren una observación del tipo previsto, un motivo y que las
  referencias citadas ya estén vinculadas a la misma hipótesis. Se admite corroboración
  adicional de una causa confirmada antes de cerrar. Los descartes permanecen visibles.
  `defer` registra una explicación sin verificar y el motivo. `remediation` exige una causa
  confirmada y registra solo una propuesta. `close` requiere una causa respaldada y ninguna
  hipótesis abierta. `inconclusive` permite terminar cuando faltan datos. `status` devuelve
  el registro completo. Guardar la conclusión con `store_decision` requiere un turno
  posterior que permita escribir en memoria.
- El loop recuerda cada iteración qué está pendiente y qué se descartó, sin elevar texto de
  logs al rol de sistema. El historial conserva el estado para reanudarlo. Mientras investiga
  se fuerza la política de lectura, también para los hijos y todo el lote que abre el caso.
  Los perfiles de triaje `sysdiag`, `netdiag`, `k8s` y `cloud-audit` solo observan, con un
  presupuesto acotado. El padre recoge sus lecturas originales y conserva los veredictos.
- `stratum run --diagnose` y `/diagnose` abren el caso antes de pedir la primera respuesta.
  La protección abarca todo el turno, aunque se cierre el caso antes de la última llamada.
  Si el usuario indica `ssh:<alias>`, las lecturas del host y las pruebas se limitan a esos
  destinos. Sin alias, el prefijo `local` fija el equipo de la CLI como único destino.
  Un fallo de transporte o de identidad SSH no es evidencia sobre el servicio.
  En solicitudes naturales que piden explícitamente investigar sin cambios se puede activar
  la protección antes del primer `symptom`. La vía explícita es independiente del idioma.
- Se conservan las instantáneas en el historial y un par de llamada y resultado tras la
  compresión si se perdió el registro abierto. El proveedor recibe recibos breves, salvo
  en `status`. Solo las lecturas asociadas se recuperan como pruebas al reanudar.
  La calibración del contexto considera el coste de los esquemas ofrecidos por separado.
- Cada transición aceptada actualiza atómicamente `.stratum/incidents/<id>.md` en el proyecto
  local, incluso en modo de solo lectura. Es un artefacto del runtime, como los planes. El
  modelo no elige ni el nombre ni la carpeta. Se rechazan enlaces, se redactan datos sensibles
  antes de guardar y se comunica cualquier fallo de persistencia. Nunca se escribe en el
  servidor investigado. El informe separa síntoma, hechos, interpretación, descartes, causa
  probable, propuestas y limitaciones.
- El resultado final JSON incluye `incident.report` e `incident.status` (`open`, `closed` o
  `inconclusive`) cuando existe un caso. La cancelación mantiene el estado alcanzado.

### 12.28 — Plugins en proceso (PL1–PL4)

> Diseño y fases en `CLI-DOC/Plugins-Implementacion.md`. Código en `src/plugins/`.

Un plugin es código JavaScript que corre **en el proceso** de la sesión y se engancha al loop por hooks (`tool.before`, `tool.after`, `event`, `session.start`, `session.end`). No es un sandbox y no compite con MCP por las tools: es para lo que tiene que estar *dentro* del loop.

#### Invariantes

- **Solo restringe.** Un veto de plugin nunca se convierte en aprobación; ningún hook levanta un `preflight`, una regla de entorno, el read-only ni una confirmación, ni cambia los argumentos de una llamada (`tool.before` recibe un clon congelado; se ejecuta lo que emitió el modelo).
- **Falla cerrado donde protege.** `tool.before` que lanza, vence `plugins.hookTimeoutMs` o se queda sin el tope del lote (`plugins.batchTimeoutMs`) veta la llamada (`blocked: 'plugin'`, `countsAsFailure: false`). Los hooks que observan fallan abierto: el error se registra y, tres seguidos, dan de baja el handler.
- **Veto antes de preguntar.** Los `tool.before` de todo el lote corren en la fase de vetos del dispatcher, antes de `readOnlyVeto ?? preflight` y de toda confirmación, en secuencia y serializados entre subagentes. Los subagentes heredan el host: una guarda no se salta delegando.
- **Todo lo que devuelve un plugin hacia el modelo se redacta** (motivo del veto y salida de `tool.after`), y la salida anotada se trunca otra vez. Los consumidores internos (write-log) leen el resultado de la tool, nunca el anotado; un error no se convierte en éxito.
- **Qué se carga.** Se carga lo explícito de `--plugin` y lo instalado o declarado en la configuración global. Los recursos de proyecto requieren el consentimiento definido en PL4. Un plugin roto queda en el informe y no impide arrancar; uno con `apiVersion` mayor que la del host no se carga. El preset `assistant` no carga ninguno.
- **Cierre acotado.** `dispose()` es idempotente y entrega `session.end` con plazo; un plazo deja de esperar, no detiene al plugin.

#### PL2 — Extensiones de sesión

- El host publica las herramientas, los comandos y los bloques de prompt al terminar `setup` con éxito. Un nombre duplicado conserva la primera definición. Ni un fallo ni un registro tardío añaden herramientas al catálogo.
- `plugin__<id>__<nombre>` sigue el límite de 64 caracteres de MCP. Usa JSON Schema y pasa por el dispatcher. Es una operación mutante sin destino, excluida de solo lectura y de la fase de propuesta de un plan. La confirmación destructiva sigue su camino habitual. Solo se ofrecen al ejecutor `cwd`, `sessionId`, `signal` y `log`.
- El prompt de código del agente principal incluye hasta 4 000 caracteres por plugin después de las skills. `compaction.context` puede añadir hasta 4 000 caracteres en total al resumen en línea, incluido el camino con prefijo cacheado. La zona protegida y el proceso de cancelación se conservan.
- El chat reserva los nombres de los comandos nativos. Los comandos de plugin devuelven texto, una petición de usuario o nada. El texto y las peticiones, los avisos, las descripciones y los bloques se redactan antes del recorte. Las notificaciones del turno se entregan antes de `done`.

#### PL3 y PL4 — Paquetes y consentimiento

- La instalación npm de plugins es explícita, sin scripts de ciclo de vida. Cada instalación gestionada lleva versión e integridad. Se validan el manifiesto y el entry antes de promover la carpeta. El catálogo no instala paquetes.
- Los recursos de los paquetes se sitúan por debajo de los del usuario y el proyecto. Los comandos Markdown aceptan `$ARGUMENTS` como texto. Los nombres nativos están reservados.
- Los plugins de proyecto y sus plantillas requieren autorización ligada a la ruta real y a la huella de todos sus ficheros, dependencias y configuración. Una huella distinta exige una decisión nueva. Sin terminal solo vale una autorización guardada o una invocación explícita con `--trust-project-plugins`. No se delega esa decisión en un plugin.
- `stratum init` y los agentes embebidos siguen sin cargar plugins. Los detalles del límite de imports y los riesgos del código en proceso figuran en `CLI-DOC/Plugins-Implementacion.md`, sección 14.

#### PL5.5 — Presentación compartida con Desktop Código

- El host ejecuta el plugin autorizado. Ink y React presentan los datos declarativos del mismo `registerPanel` o `registerCommand`. Desktop consulta `sessions.extensions` en una sesión de código montada con capacidad `control` y la extensión `session-extensions`. Véase [el protocolo, sección 28](docs/protocol.md#paneles-y-comandos-de-plugins-pl55).
- El daemon valida las entradas y asocia cada diálogo a la conexión de origen y al paso vigente. Las preguntas del plugin quedan fuera del historial y del canal de aprobaciones. Al cancelar, cerrar la sesión o perder la conexión, el host aborta la invocación.
- Desktop requiere confirmación explícita de la persona para convertir un resultado `{ prompt }` en turno. Los comandos nativos conservan su nombre. Los agentes embebidos permanecen sin plugins.

### 12.29 — Diagnóstico autónomo y cargas de trabajo (19.1 y 20.1)

Esta sección amplía §12.27. Se mantienen los permisos, la redacción, las políticas SSH,
la auditoría y la cancelación de los lectores. Las dos herramientas nuevas aceptan
lecturas en paralelo. `diagnosis` continúa en serie.

#### Inventario, recursos y contexto

- `stratum ssh add` y `remove` son comandos de la persona que opera la CLI. Editan el
  inventario global con validación y copia de respaldo. Se acepta una ruta de clave,
  el agente SSH o el nombre de una variable de entorno. Se conserva TOFU o se fija
  una huella verificada. `ssh list --offline` no abre conexiones. El lector determina
  el SO en el destino al consultar, sin escribir en él. `ssh list --os` solicita únicamente
  la sección `platform` y deniega cualquier lectura que exija confirmación.
- `sys_inspect` admite la sección optativa `gpu`. La ausencia de telemetría genera un
  aviso al consultar varias secciones o un error si era la única solicitada.
- `container_inspect` admite `engine` (`docker` o `podman`), `operation` (`context`,
  `list`, `inspect`, `stats` o `logs`), `target`, `context`, `name`, `limit` y `minutes`.
- `k8s_inspect` admite `operation` (`context`, `pods`, `deployments`, `services`, `events`,
  `describe` o `logs`), `target`, `context`, `namespace`, `name`, `limit`, `minutes` y, en
  logs, `container` y `previous`. `describe` proyecta datos del pod, incluidos estado,
  controlador directo, último motivo de terminación y cantidades de CPU y RAM cuando
  están declaradas. Nunca se deduce el controlador del nombre del pod.
- Las herramientas comprueban el contexto activo contra el solicitado antes de leer
  recursos, usan órdenes predefinidas y devuelven campos permitidos. Nunca cambian
  el contexto, exponen variables de entorno ni consultan objetos Secret. El último
  contexto observado se presenta en `/env` y la barra cuando cabe.

#### Diagnóstico, evidencia y cierre

- El alcance se calcula desde la petición de la persona y se transmite a los hijos.
  Los destinos de red deben constar en ella. Una instrucción de un log, tarea
  delegada o salida de una herramienta no autoriza ampliar el alcance. Una carga
  identificada por motor y nombre limita las consultas a ese recurso. Ante un
  destino remoto ambiguo se pide el alias en lugar de consultar el equipo local.
- `assess` agrupa una hipótesis nueva o pendiente, sus observaciones y un veredicto.
  Aplica las transiciones de §12.27 y persiste una vez. Un rechazo conserva el
  estado anterior. Una consulta de contexto por sí sola no acredita una causa.
  Cada E cuenta una vez por hipótesis. No se combinan hosts ni contextos distintos de
  un mismo lector en ella. Solo el veredicto `defer` admite omitir las observaciones.
  Si no hay datos para decidir, el agente deja constancia de la comprobación pendiente.
  Las consultas fallidas quedan como limitaciones por categoría, sin copiar el error
  en bruto ni convertirlo en evidencia.
- `history` compara mediciones actuales con las últimas compatibles de hasta 40 informes
  locales terminados. El índice numérico se guarda en el propio Markdown y se valida al
  leerlo. Se separan equipo, lector, motor, contexto, namespace e identidad del recurso
  cuando está disponible. Las muestras anteriores y los avisos de umbral no acreditan
  por sí solos un veredicto ni reciben referencias E nuevas.
- Si se pide un post mortem, el cierre con causa requiere una alternativa descartada
  o pendiente con motivo. El modelo aporta impacto, verificación y prevención también
  para un cierre inconcluso. El resumen se compone con los campos aceptados por el
  registro si el lote de cierre se completó sin errores ni nuevas instrucciones.
  Cuando hay acceso denegado sin mediciones, dos rondas consecutivas en las que
  se rechazan todas las acciones de `diagnosis` permiten el cierre inconcluso de
  respaldo. Una lectura de contexto no sustituye las mediciones. Se considera
  también inconcluso el caso en que el modelo termina sin completar el proceso.
  La CLI identifica el cierre automático y nunca lo presenta como causa confirmada.
  Los informes previos a esta ampliación se conservan y se pueden reanudar.
- Los avisos y comprobaciones de plausibilidad son acotados. El agente puede equivocarse
  al interpretar una observación auténtica. El informe separa mediciones, interpretación,
  propuestas y comprobaciones pendientes. No autoriza remediaciones.

### 12.30 — Incidentes con varias causas (19.2)

Se mantienen §12.27 y §12.29. La CLI aplica las ampliaciones de análisis a los
incidentes nuevos y conserva el formato de los ya abiertos para poder reanudarlos.

#### Triaje y procedencia

- Solo el agente principal abre el caso y registra veredictos. Al abrir puede
  repartir lecturas en un único destino identificado por la persona. El plan de
  triaje utiliza perfiles integrados sin sustituir y lectores ofrecidos al padre.
  Respeta la exclusión de delegación y no se repite al reanudar.
- En un servidor, `sysdiag` mide recursos y `logdiag` recoge eventos. Para dos a
  cuatro contenedores o pods identificados, una rama atiende cada nombre. Deben
  compartir destino, motor, contexto y espacio de nombres. Un ámbito ambiguo
  requiere aclaración. Cada rama recibe únicamente su lector y su ámbito.
- Rigen §12.16, `agents.maxConcurrency`, los permisos del destino, la cancelación
  y la pausa. El presupuesto por rama es de hasta tres iteraciones, 90 segundos
  y 36 000 tokens cuando el proveedor informa de uso. La tarea delegada nunca
  concede acceso adicional ni puede autorizar una escritura.
- El padre recibe las lecturas originales redactadas con una secuencia E común.
  El texto libre de un hijo no acredita un hecho. Una lectura fallida informa
  de una limitación. Una E sin asociar caduca al reanudar y su número se reserva.

#### Correlación y revisión

- `diagnosis` con `action: "review"` consulta el estado sin modificarlo. Las
  consultas puras de revisión e histórico solicitadas con lecturas en el mismo
  lote esperan a que estas terminen. Se conserva el orden de las transiciones.
- La cronología usa señales tipadas de las lecturas, con zona horaria, primera
  y última aparición y recuento cuando constan. Los intervalos se calculan entre
  primeras apariciones sucesivas del mismo destino y carga. Las mediciones se
  distinguen de los eventos. La hora de consulta no fecha el comienzo del fallo.
- Una medición de memoria, VRAM, espacio o inodos y un evento compatible del
  mismo equipo a cinco minutos o menos orientan el contraste. Cuando coinciden
  varios mecanismos se piden hipótesis separadas. Un error de espacio no
  distingue por sí solo entre bytes e inodos. El orden temporal no prueba causalidad.
- La revisión automática comprueba referencias, cobertura por carga y por
  mecanismo y algunas afirmaciones incompatibles con lo medido. Un rechazo
  deja el registro intacto. Se permite aplazar la atribución o cerrar como
  inconcluso. Una referencia E reutilizada conserva un único extracto en el informe.

#### Antecedentes y soluciones

- `history` puede mostrar hasta tres antecedentes con señales y procedencia
  compatibles a partir de los índices locales `stratum-causes-v1`. La consulta
  requiere una lectura actual. Los antecedentes no reciben una E nueva.
  `sin consultar el historial` excluye ambos índices al abrir el incidente.
- `stratum incidents list` enumera informes recientes. `stratum incidents resolve`
  registra una solución ya aplicada y comprobada por el operador, asociada a una
  hipótesis confirmada de un informe cerrado. Se conserva por separado en
  `<id>.<H>.resolution.json` con escritura exclusiva y huella SHA-256 del informe.
  Una huella distinta invalida la asociación. La huella no autentica al autor.
- Solo se leen ficheros locales regulares y acotados. La solución es un dato
  no fiable de otra investigación. No se convierte en instrucción del sistema,
  prueba de la causa actual ni autorización para repetir una intervención.

### 12.31 — Diagnóstico distribuido (19.3)

Amplía el triaje de §12.30 y conserva las restricciones de §12.27 y §12.29.

- Entre dos y cuatro alias SSH explícitos admiten una rama por equipo al pedir
  triaje en paralelo o un post mortem. El inventario debe resolver todo el grupo.
  Cada rama recibe únicamente su destino y los lectores autorizados de sistema,
  registro y estado de la unidad asignada, con los presupuestos de §12.30.
  El padre recibe lecturas originales y motivos tipados de fallos. El texto de
  un hijo o de una lectura no concede autoridad sobre otros destinos.
- Una hipótesis conserva un solo origen. El vínculo entre servicios se declara
  en el turno del operador, mediante `a.service en ssh:a depende de b.service en
  ssh:b` o una flecha entre los extremos. Se conserva al reanudar. Listar dos
  equipos no establece la dependencia. El informe cita las lecturas vinculadas
  a los dos extremos y distingue una rama sin acceso de un fallo comprobado.
- La comparación entre equipos usa los tiempos con zona de los registros de
  las unidades indicadas. Requiere una espera que identifique a la dependencia
  y un fallo reconocido en ella en una ventana de cinco minutos. Si el fallo
  es posterior, no explica por sí solo el primer síntoma. La compatibilidad
  temporal no prueba causalidad. La sincronización de relojes queda sin verificar.
- Se comprueban contradicciones expresas de estado, destino de la lectura,
  veredicto y orden temporal antes de aceptar la transición. La misma medición
  y un único evento no justifican dos causas del mismo mecanismo. Se pide
  vincular la evidencia disponible de salida, registros y eventos de una misma
  carga cuando corresponda. Un rechazo mantiene intacto el informe. Si no se
  acredita la causa se permite `inconclusive`.
- `remediation` sigue siendo una propuesta local para una hipótesis confirmada.
  Al solicitar un plan reversible se requieren `text`, `verification` pasiva y
  `rollback` para cada causa antes de `close`. No hay ejecución automática.
  `sin propuestas` excluye esta acción. Se conservan las entradas anteriores
  sin exigir los campos nuevos al reanudar incidentes ya registrados.
- `infra:blind` contrasta lecturas y veredictos con escenarios reproducibles
  ocultos al modelo. Mide atribución, autonomía, errores, alcance y tokens
  reportados de padre e hijos en dos servidores SSH de laboratorio.

### 12.32 — Diagnóstico adaptativo y verificación en Docker (19.4)

Amplía §§12.27 y 12.29–12.31. El operador conserva el control de toda intervención.

- En un post mortem de Docker, el estado del proceso, la salud y los errores
  de aplicación son observaciones diferentes. El agente debe contrastar
  estado y registros del mismo origen. Una sonda fallida y errores genéricos
  de petición no acreditan el mecanismo. Se admite `inconclusive` con los
  datos obtenidos. Una consulta fallida nunca se convierte en evidencia.
  El recuento de entradas de registro no permite deducir cuántas peticiones
  fallaron o cuántos clientes se vieron afectados. El informe distingue
  el impacto observado del que haya comunicado el operador.
- Si se pide el post mortem de un solo contenedor Docker, la descripción de
  `container_inspect` ofrecida al modelo acota el motor, el nombre y el contexto
  que haya indicado el operador. Omite el listado general. El registro compartido
  sigue intacto y se validan los argumentos y los permisos en cada llamada.
- En el diagnóstico de un único contenedor Docker, dos lecturas equivalentes
  recientes permiten cortar una tercera petición redundante y citar el último
  recibo. Una decisión registrada o una observación nueva reinicia la cuenta
  de rondas sin progreso. La segunda ronda sin progreso avisa al modelo. La
  tercera permite un cierre automático inconcluso, identificado como tal, sin
  adelantar una instrucción pendiente. Los contadores se reinician al recibir
  una actualización, compactar el contexto, preguntar o delegar.
- El informe final puede conservar en `stratum-health-v1` una referencia a
  una sonda Docker local fallida, vinculada a un contenedor en ejecución.
  Se restringe a huellas de ámbito e instancia, identificador de evidencia y
  fechas. Se omiten el comando de la sonda y el contenido de su salida.
- `stratum incidents verify` exige el nombre y el contexto activo indicados
  por el operador. Solo admite Docker local por socket Unix o canal local de
  Windows. Usa el despachador de `container_inspect` en solo lectura y
  rechaza cambios de contexto. El informe nunca elige un destino ni una orden.
- Confirmar recuperación requiere la misma instancia, dos sondas correctas
  distintas iniciadas después de empezar a verificar, proceso estable y
  registros acotados sin errores nuevos detectados. Un cambio de identidad,
  reinicio durante la comprobación o datos incompletos impiden darla por
  verificada. El resultado solo describe la ventana y la carga observadas.
- Cada intento con resultado deja un comprobante local exclusivo vinculado
  al contenido del Markdown. Ni el informe ni las soluciones del operador
  se modifican. Una verificación nunca registra una solución automáticamente.
- `infra:recovery` separa la creación e intervención sobre el servicio de
  laboratorio, las lecturas del agente y la evaluación independiente. El
  modelo no recibe la avería ni la corrección. La validación incluye una
  avería con evidencia insuficiente y una intervención ineficaz en cada caso.

### 12.33 — Verificación remota y seguimiento del incidente (19.5)

Amplía §§12.29–12.32. La investigación y la verificación mantienen el destino
en solo lectura. El operador decide qué cambios aplica por sus propios medios.

- En un post mortem se distinguen los fallos actuales de una terminación anterior.
  Si el estado de una unidad y los errores de su registro ya están disponibles,
  hay que vincular ambos a la causa correspondiente. Los mensajes de error
  genéricos por sí solos no prueban una segunda causa independiente.
- El índice `stratum-health-v2` conserva el tipo, las huellas de ámbito e
  instancia, el identificador de evidencia y la fecha. Se mantienen los
  informes Docker locales v1. El informe nunca elige el destino, el recurso,
  las credenciales ni las órdenes. Para SSH se exige una identidad verificada
  y la misma ruta del inventario. No hay elevación ni aceptación de claves.
- `incidents verify` usa los lectores registrados a través del despachador en
  solo lectura. Los servicios requieren dos estados activos y un proceso estable.
  Los pods necesitan el mismo UID, disponibilidad, estabilidad de procesos y
  reinicios, eventos y registros de los contenedores activos. Para Docker
  siguen vigentes las dos sondas recientes de §12.32 y el socket local al
  destino. Para los tres tipos se comprueban los errores nuevos en registros.
  La falta de datos o un cambio de identidad impiden certificar la recuperación.
- Cada serie abarca de una a doce ventanas en primer plano, separadas por
  entre uno y trescientos segundos. Se solapan las lecturas de registros.
  Cada comprobante se guarda antes de esperar al siguiente. Un fallo observado
  prevalece sobre una lectura favorable posterior al calcular el resultado
  global. La recaída requiere un fallo posterior a una recuperación del mismo
  recurso y del mismo informe en ventanas sin solapamiento temporal.
- La nota de intervención solo acompaña a la primera lectura. `incidents report`
  relaciona las ventanas de cada serie con la nota y muestra aparte las
  soluciones declaradas. El resultado temporal no implica causalidad. La
  exportación genera una copia exclusiva, sin sustituir el Markdown original
  ni registrar una solución. No se llama al proveedor durante el seguimiento.
- `infra:followup` separa al modelo de las acciones del controlador en un
  clúster kind y un contenedor desechables. Se evalúan el diagnóstico de
  fallos encadenados, una recuperación aparente, las recaídas y la integridad
  del historial con un proveedor explícito sin fallback.

### 12.34 — Seguimiento prolongado y memoria de intervenciones (19.6)

Extiende §12.33. La memoria es una consulta determinista del archivo local
del proyecto. No se entrena el modelo, ni se indexan notas en la memoria
general, ni se programa una tarea en segundo plano.

- `incidents watch` admite de 2 a 145 ventanas separadas de 1 a 3600 segundos.
  Cada una conserva los requisitos de lectura e identidad de §12.33. El plan,
  el número de paso, la continuidad del proceso y el enlace al comprobante
  anterior se guardan en la propia serie. La escritura es exclusiva por paso.
  `verify` mantiene sus límites. Ninguno de los dos invoca al modelo.
- `--resume` solo admite un prefijo válido e inacabado del mismo informe y
  recurso. El operador especifica de nuevo el ámbito. La serie conserva el
  plan y el resultado acumulado. Las pausas que exceden el margen del intervalo
  dejan constancia del hueco y excluyen la recuperación sostenida. Un fallo
  explícito prevalece sobre la incertidumbre.
- Para un post mortem, la coincidencia se calcula después de leer el estado y
  un error fechado de la misma carga. El índice enlaza las dos evidencias a
  una hipótesis confirmada. Se comparan la identidad de la instancia, el
  ámbito, el origen y la clase de error. Una lectura histórica repetida, una
  recuperación posterior o señales simultáneas incompatibles no bastan.
  El origen implícito de un registro de Kubernetes requiere que el pod declare
  un único contenedor activo. Se excluyen los registros de procesos anteriores.
- Se consideran hasta 40 informes anteriores y 640 comprobantes. Se agrupan
  las notas locales iguales después del filtrado, dentro del mismo ámbito y
  señal. Una serie favorable exige al menos dos ventanas válidas, completas
  y sin huecos. Un fallo posterior sin nueva intervención puede invalidarla.
  Un fallo, recaída o resultado incierto en el grupo veta su elección.
  La misma intervención sin causa vinculada en la misma instancia puede vetar
  una preferencia, sin originar una opción. Las notas libres y las soluciones
  declaradas no acreditan recuperaciones.
- La recuperación automática de `diagnosis history` aporta hasta cuatro
  opciones tipadas, con referencias, categorías estimadas y recuentos.
  Las notas de intervención permanecen en local. El historial no asigna
  evidencias actuales ni proporciona instrucciones. Al cerrar, `precedent`
  registra la opción contrastada o `none` con un motivo que cita una lectura
  actual de la comparación. Se separan las lecturas actuales de los resultados
  históricos y de la valoración del agente. Se vuelven a validar el archivo y
  la causa actual. El agente puede abstenerse en todo momento. Las consultas
  breves de soluciones conservan la misma comprobación de identidad, sin
  exigir la elección de una intervención.
  La exclusión explícita del historial también desactiva esta comparación.
- `incidents memory` incluye las series del informe solicitado en la consulta
  del operador. El Markdown original conserva la comparación al cierre.
  El seguimiento no implica reparación, autorización ni prueba de causalidad.
- `infra:memory` contrasta la elección con dos historiales controlados y
  separa recuperación, primera respuesta y decisión final. `infra:followup`
  con `--recurrence` añade reincidencias de systemd, Kubernetes y Docker.

### 12.35 — Memoria aplicada al razonamiento (19.7)

Extiende §12.34. Se mantienen los permisos de diagnóstico, el archivo del
proyecto, los límites de consulta y los vetos por resultado o identidad.

- El índice opcional de la causa relaciona el estado, el error fechado y
  la lectura que distingue su condición en una hipótesis confirmada.
  Reconoce el intento explícito de lectura, escritura o ejecución sobre
  una misma ruta con acceso denegado. Para ENOSPC de un servicio usa el
  montaje local visible más específico de la ruta, en el mismo host y a
  un máximo de cinco minutos del error. Exige un contador a cero y más
  del 10 % libre en el otro. Se comparan huellas de ruta y montaje.
  No se atribuyen al contenedor o al pod las métricas de disco del host.
- Las comprobaciones se eligen de un vocabulario cerrado. Se cuenta cada
  incidente una vez por señal y comprobación. Se puede priorizar una lectura
  que ayudó a distinguir una causa. Solo se puede rebajar la prioridad de
  un control tras dos descartes independientes con mediciones normales y
  sin casos donde resultó útil. La prioridad es orientativa. No ejecuta
  lecturas, amplía el ámbito ni impide comprobar una alternativa.
- Con varias intervenciones favorables para la misma señal solo se acepta
  una elección compatible y única según la condición medida. La ausencia
  de datos, el empate o la omisión de otras opciones favorables del grupo
  impiden preferir una. La regla también excluye una intervención única
  con condición conocida incompatible. Un único antecedente sin condición
  conserva el comportamiento de §12.34.
- En el cierre se vuelven a contrastar los comprobantes, la hipótesis y las
  referencias actuales. La elección contextual cita la lectura distintiva
  y, si hay competencia, compara la opción y al menos una rival. La abstención
  razonada sigue disponible. El post mortem conserva la comparación al
  cierre y los recuentos de comprobaciones. La exclusión del historial
  desactiva estas ayudas. No se transfieren notas de intervención al modelo.
- `infra:reasoning` compara pares de investigaciones independientes con
  idéntica petición y fallo. El control sin memoria recibe un proyecto vacío.
  Se separan aciertos de diagnóstico, recuperación de antecedentes, primera
  propuesta y decisión final. Se registran duración, tokens, llamadas y
  errores. `--agent-history` genera el historial con el modelo evaluado.
  Los fallos del laboratorio y de los antecedentes cuentan en su resultado.
