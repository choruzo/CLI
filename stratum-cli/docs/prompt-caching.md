# Prompt caching: qué se mide y cómo se ordena el prompt

Un backend que cachea el prompt solo reutiliza un **prefijo**: procesa de nuevo todo lo que viene
detrás del primer byte que cambia respecto a una petición anterior. Stratum no cachea respuestas ni
guarda prompts por su cuenta; lo que hace es

1. **medir** cuánto del prompt reutilizó el backend en cada llamada, con los datos que el propio
   backend reporta, y
2. **no romper** ese prefijo sin necesidad: las tools se ofrecen siempre en el mismo orden y con sus
   schemas serializados igual, y la conversación solo crece por el final.

Todo sale de la traza de sesión (`src/trace/`): no hay almacenamiento ni telemetría aparte.

- [Qué se mide](#qué-se-mide)
- [Dónde se ve](#dónde-se-ve)
- [Cómo se ordena el prompt](#cómo-se-ordena-el-prompt)
- [Qué invalida el prefijo](#qué-invalida-el-prefijo)
- [Capacidades por provider](#capacidades-por-provider)
- [Escenarios de eval](#escenarios-de-eval)
- [Las preguntas que se pueden contestar](#las-preguntas-que-se-pueden-contestar)
- [Resultados medidos](#resultados-medidos)
- [Limitaciones](#limitaciones)

## Qué se mide

### Uso de caché de una llamada

El `usage` de cada backend se normaliza a una forma común (`TokenUsage` / `CacheUsage` en
`src/providers/cache.ts`):

| Campo | Significado |
|---|---|
| `promptTokens` | Tokens de entrada **totales**, incluidos los servidos de caché. |
| `cachedReadTokens` | Tokens de entrada que el backend sirvió de su caché. |
| `cacheWriteTokens` | Tokens que la llamada escribió en caché (solo lo reporta Anthropic). |
| `uncachedPromptTokens` | `promptTokens − cachedReadTokens`: lo que hubo que procesar. Derivado. |
| `cacheHitRate` | `cachedReadTokens / promptTokens`. Derivado. |

De dónde sale `cachedReadTokens`, por orden de preferencia:

| Backend | Campo que se lee |
|---|---|
| OpenAI, vLLM (`--enable-prompt-tokens-details`), llama.cpp reciente, LiteLLM | `usage.prompt_tokens_details.cached_tokens` |
| Anthropic (nativo o a través de LiteLLM / OpenRouter) | `usage.cache_read_input_tokens` (y `cache_creation_input_tokens` como escritura) |
| DeepSeek | `usage.prompt_cache_hit_tokens` |
| llama.cpp | `timings.cache_n` (tokens del prompt reutilizados del KV cache) |

**Nunca se estima.** Si el backend no reporta ninguno de esos campos, `cachedReadTokens` queda sin
definir y con él todos los derivados: en la traza no aparece, en las métricas es `null` y en los
informes sale `n/d`. Un `0` reportado, en cambio, es un dato: una llamada fría. Ollama, por ejemplo,
reutiliza su KV cache pero su API compatible no dice cuánto: de él solo se obtiene la estabilidad del
prefijo (más abajo).

Dos casos de borde que la normalización resuelve: el formato nativo de Anthropic deja `input_tokens`
**sin** lo cacheado (se suma), y una pasarela que reporte más tokens leídos de caché que
`prompt_tokens` se trata igual.

### Fría y templada

Una llamada es **fría** (`cold`) si el backend no reutilizó nada (`cachedReadTokens === 0`) y
**templada** (`warm`) si reutilizó algo. Sale del dato, no de la posición: la primera llamada de una
sesión puede ser templada (otra sesión dejó el prefijo en caché) y la décima puede ser fría (la caché
caducó). El TTFT —tiempo hasta el primer token, que ya estaba en la traza— se agrega por separado
para cada clase (`ttftColdMs`, `ttftWarmMs`).

### Estabilidad del prefijo (lado cliente)

Además de lo que diga el backend, el `TraceRecorder` compara el prompt de cada llamada con el de la
anterior **del mismo agente** y anota en el paso (`data.prefix`):

| Campo | Significado |
|---|---|
| `chars` | Tamaño del prompt, en el orden en que un backend lo procesa: tools, system, conversación. |
| `sharedChars` | Caracteres iniciales idénticos a los de la llamada anterior. Ausente en la primera llamada de un agente en ese proceso. |
| `diverged` | Dónde deja de coincidir: `tools`, `system` o `history`. Ausente si solo se añadió al final. |
| `divergedAt` | Índice del mensaje que cambió. |
| `tools`, `system` | Huella (8 hex de sha1) de los schemas de tools y del prompt del sistema. |

Es lo que una caché de prefijo **podría** reutilizar, y funciona con cualquier backend. A la traza va
el recuento, nunca el texto: el prompt anterior se retiene solo en memoria para compararlo, y las
definiciones de tools no se escriben en ningún registro.

La métrica agregada es `prefixStability`: caracteres compartidos / caracteres totales, sobre las
llamadas que tienen con qué compararse.

### Roturas de caché

Una **rotura de caché** es una pérdida **demostrable con lo que reporta el backend**, y solo eso.
`cacheBreaks(model)` (`src/trace/model.ts`) marca una cuando una llamada leyó de caché **menos
tokens que la llamada anterior** del mismo agente: esos tokens estaban en caché —el backend los
sirvió— y han dejado de servir.

No es «todo el potencial de caché que podría haberse reutilizado». En concreto, **no** es una rotura:

- que una llamada lea más (o lo mismo) que la anterior sin llegar al prompt anterior entero, aunque
  Stratum haya reescrito el prompt entre medias (`prefix.diverged`). Ningún backend reporta cuánto
  del prompt anterior dejó guardado —hay granularidad de bloque, tamaño mínimo cacheable y
  caducidad—, así que ahí no hay pérdida que demostrar;
- nada que salga solo de `prefix.sharedChars`: son caracteres medidos en el cliente y **no se
  convierten a tokens**;
- una llamada cuyo backend no reporta caché: ni rompe ni corta la comparación entre las que sí.

El detector es conservador a propósito: prefiere no avisar a inventar una rotura. Lo que el prompt
deja de repetir sin que el backend lo acuse se ve en `prefixStability` y en «Deja de coincidir en»
de cada paso, que miden lo que hace Stratum, no lo que hizo la caché.

La pérdida la demuestra el backend; la **causa** es una atribución: lo que el cliente vio cambiar en
el prompt entre las dos llamadas.

| Causa | Qué pasó |
|---|---|
| `tools` | Cambió la lista de tools ofrecida (o su orden). |
| `system` | Cambió el prompt del sistema. |
| `history` | Se reescribió un mensaje ya enviado. |
| `compression` | Esa reescritura fue una compresión de contexto. |
| `model` | Otro provider u otro modelo: otra caché. |
| `backend` | El prompt solo creció por el final y aun así se leyó menos: caducó, u otra petición ocupó la caché. Stratum no cambió nada. |
| `unknown` | Traza anterior a `prefix`: no hay con qué atribuirlo. |

Solo se cuentan con datos del backend, y nunca en la primera llamada de un proceso: reanudar una
sesión horas después no es una rotura, es otra caché.

**Una rotura de caché no es un error del agente.** No entra en `toolErrors`, `llmErrors`, `hadErrors`
ni en ninguna tasa de fiabilidad; en `eval compare` tiene su propia categoría (`cache`).

## Dónde se ve

| Sitio | Qué muestra |
|---|---|
| `/auditor`, `stratum auditor` | Por llamada: fría o templada, tokens leídos de caché, sin caché, escritos, acierto, prefijo repetido, dónde dejó de coincidir, huellas, y la rotura con su causa. En el pie: acierto global, frías · templadas, TTFT de cada clase, roturas, prefijo estable. |
| Stratum Desktop (panel Trayectoria) | Lo mismo, desde `trace/model.ts`. |
| `stratum stats` | Bloque «Caché de prompt» (acierto, tokens sin caché, frías · templadas, TTFT, roturas por causa, prefijo estable) y, por **provider/modelo**, acierto y TTFT frío y templado. |
| `stratum eval run` / `report` | `caché N %` y roturas por escenario; en el resumen, acierto, frías · templadas, TTFT y prefijo estable. |
| `stratum eval compare` | Regresiones y mejoras de caché por escenario, y las mismas métricas en el resumen agregado. Ver [`eval.md`](eval.md#caché-de-prompt). |

Todas esas cifras son de las llamadas **del loop** (agente y subagentes). Las llamadas auxiliares
—extracción de memoria, compresión, resumen de sesión— tienen otro prompt y se miden aparte, por
origen: ver [Llamadas auxiliares](#llamadas-auxiliares).

Las trazas anteriores siguen leyéndose: el campo `cachedTokens` que ya se guardaba se toma como
`cachedReadTokens`, y lo que no registraban (`prefix`) queda en `null`.

## Cómo se ordena el prompt

Una petición tiene tres partes, en el orden en que la mayoría de los backends las procesa: las
definiciones de tools, el system prompt y la conversación.

### 1. Definiciones de tools

`ToolRegistry.toToolSchemas()` las emite en orden canónico:

1. las **built-in**, en su orden de registro, que fija el código (`registerBuiltinTools`);
2. las **MCP** (`mcp__*`), ordenadas por nombre.

El orden de registro de las MCP no es estable: con arranque `lazy` depende de qué server conecta
antes, una reconexión las retira y las vuelve a registrar al final, y cada server anuncia su catálogo
en el orden que quiere. Como las tools van al principio del prompt, un cambio de orden invalidaba
todo lo demás.

Lo mismo pasa **dentro** de cada definición MCP: el JSON Schema de sus parámetros lo serializa el
server, y el orden de sus claves puede cambiar entre arranques (otra versión, otro runtime, un mapa
sin orden) sin que el schema cambie. Por eso se envía en **forma canónica** (`canonicalJson`,
`src/tools/canonical-json.ts`): claves de cada objeto ordenadas a todos los niveles, por unidades de
código y no por configuración regional; los arrays (`required`, `enum`, `anyOf`) conservan su orden;
ningún tipo ni valor cambia y el schema que registró el server no se muta (se canonicaliza una copia,
una vez por schema). Dos schemas equivalentes dan la misma petición byte a byte y la misma huella
`prefix.tools`.

Los schemas de las built-in **no** se reordenan: salen de Zod en un orden que fija el código, así
que ya son deterministas, y reordenarlos cambiaría lo que ve el modelo sin ganar nada.

### 2. System prompt

`buildSystemPrompt` (`src/agent/system-prompt.ts`) lo ensambla así:

| # | Bloque | Cambia cuando… |
|---|---|---|
| 1 | Instrucciones base (`BASE_PROMPT`) | se actualiza Stratum |
| 2 | `<env>`: modelo, cwd, raíz del workspace, plataforma, fecha, agente o subagente | **otra carpeta, otro día, `/model`, `/provider`** |
| 3 | `# Shell` | por plataforma |
| 4 | `# Long-term memory`, `# Remote hosts (SSH)`, `# Environments` | se edita `.stratumrc.json` |
| 5 | `# Read-only mode` | `/readonly`, `--read-only` |
| 6 | `# Asking the user`, guías (`# Operating guides`) o sus cuerpos (`# Work routing`, `# Testing discipline`) | cambian los perfiles disponibles, `tools.testCommand` o `prompt.guides` |
| 7 | `# Skills`, `# Agent profiles` (ordenados por nombre), `# Active agent profile` | se añade o edita una skill o un perfil; `/agent` |
| 8 | `## Project Memory` (`STRATUM.md`) | se edita `STRATUM.md`, `/init` |
| 9 | Tareas abiertas (`todo`) y ciclo TDD, reinyectados por el loop | cada vez que el agente actualiza su lista |

Dentro de una sesión el system prompt no cambia salvo por el último bloque, así que la conversación
se reutiliza entera de una llamada a la siguiente. **Entre** sesiones, en cambio, el bloque `<env>`
va el segundo: dos sesiones del mismo proyecto lanzadas desde otra carpeta, otro día o con otro
modelo solo comparten las tools y las instrucciones base.

**`<env>` se queda donde está, a sabiendas.** Se probó a llevarlo al final del system prompt, que es
donde le corresponde por lo a menudo que cambia, y la caché mejoraba (ver
[Resultados medidos](#resultados-medidos)). Se devolvió a su sitio porque en la validación contra un
modelo local pequeño la variante con `<env>` al final dio menos respuestas finales correctas que
`main` (48 de 60 frente a 54 de 60; ver [`prompt-caching-live.md`](prompt-caching-live.md)). La
diferencia no es estadísticamente concluyente, pero la calidad funcional va antes que unos puntos de
acierto de caché: una optimización de caché que puede cambiar el comportamiento de un modelo no se
queda sin evidencia clara de beneficio neto. Si se retoma, hace falta un A/B con más muestra y más
de un modelo.

El orden lo fija `src/agent/prompt-cache-order.test.ts`.

### 3. Conversación

Solo se añade por el final. Los únicos puntos que reescriben mensajes ya enviados son la compresión
de contexto y `/clear`, `/compact` o reanudar otra sesión.

## Qué invalida el prefijo

De mayor a menor alcance. «Se pierde» es lo que el backend tiene que volver a procesar.

| Qué cambia | Se pierde | Cuándo ocurre |
|---|---|---|
| Provider o modelo | Todo: es otra caché | `/model`, `/provider`, fallback automático |
| Lista de tools | Todo lo que va detrás de la primera tool distinta: system y conversación | Un server MCP conecta tarde o anuncia un catálogo nuevo; una tool se deshabilita al agotar reintentos; cambio de modo (plan ↔ execute), de perfil de agente o de sesión, `/readonly` |
| Bloques 1–8 del system prompt | Desde ese bloque: el resto del system y la conversación | Editar config, skills, perfiles o `STRATUM.md`; `/agent`, `/readonly`, `/init` |
| `<env>` (bloque 2) | Casi todo el system prompt y la conversación; se conservan las tools y las instrucciones base | Otra carpeta, otro día, `/model` |
| Tareas abiertas / ciclo TDD | **La conversación entera** | Cada llamada a `todo` o `test_evidence` que cambie el estado |
| Compresión de contexto | La conversación a partir del resumen | Al superar el umbral, `/compact` |
| Nada (solo crece) | Nada | El caso normal |

El que más pesa dentro de una sesión es el bloque de tareas: vive en el system prompt —a propósito,
para sobrevivir a la compresión y no acumular mensajes— y el system prompt va antes que la
conversación, así que cada actualización de la lista obliga a reprocesar todo el historial. La traza
lo registra como rotura con causa `system` cuando el backend acusa la pérdida. No se ha cambiado: sacarlo del system prompt altera
cómo ve el modelo sus tareas, que es comportamiento, no caché.

## Capacidades por provider

Que una API sea OpenAI-compatible no dice nada de su caché. `CacheCapabilities`
(`src/providers/cache.ts`) describe lo que admite cada provider:

```ts
interface CacheCapabilities {
  usage: boolean;               // reporta cuánto salió de caché
  automaticPrefix: boolean;     // reutiliza solo el prefijo común
  explicitBreakpoints: boolean; // admite marcas cache_control
  cacheKey: boolean;            // admite prompt_cache_key
  sessionAffinity: boolean;     // admite session_id
}
```

Se infieren del backend (por la `baseUrl`, como el resto de la detección) y cada clave se puede
fijar en la config del provider:

```json
"providers": {
  "pasarela": {
    "type": "openai-compatible",
    "baseUrl": "http://localhost:4000/v1",
    "model": "claude-sonnet-4-5",
    "cache": { "explicitBreakpoints": true }
  }
}
```

| Backend | `usage` | `automaticPrefix` | `cacheKey` | `explicitBreakpoints` | `sessionAffinity` |
|---|---|---|---|---|---|
| OpenAI (`api.openai.com`) | sí | sí | **sí** | no | no |
| llama.cpp | sí | sí | no | no | no |
| vLLM | sí | sí | no | no | no |
| SGLang | sí | sí | no | no | no |
| Ollama | no | sí | no | no | no |
| LiteLLM / desconocido | sí | no | no | no | no |

`usage` y `automaticPrefix` son informativas: el dato de caché se lee siempre que venga. Las otras
tres **cambian la petición**, y por eso solo están activas donde se sabe que el backend las acepta
—un campo desconocido hace que algunos servidores rechacen la petición entera—:

- **`cacheKey`** → `prompt_cache_key: <sessionId>`. Agrupa en la misma caché las peticiones de una
  sesión de Stratum. De serie solo en OpenAI.
- **`explicitBreakpoints`** → marcas `cache_control: { "type": "ephemeral" }` al final del system
  prompt y en el último mensaje `user`/`tool` con texto. Para Anthropic a través de una pasarela
  compatible (LiteLLM, OpenRouter); Stratum no tiene provider nativo de Anthropic. Nunca de serie.
- **`sessionAffinity`** → `session_id: <sessionId>`, para asociar la sesión de Stratum con una
  sesión del servidor (SGLang). Nunca de serie.

El id de sesión es el de Stratum (`RunOptions.sessionId`): el de `chat`, el efímero de cada
`stratum run`, y el del padre en los subagentes.

**Trabajo futuro (no implementado).** `prompt_cache_key` es hoy siempre el id de sesión. Una clave
por sesión no comparte caché entre dos sesiones con el mismo prefijo (dos `stratum run` seguidos en
el mismo proyecto). Una opción `cacheKey: "session" | "prompt" | "none"` permitiría elegir: `session`
(lo actual), `prompt` (una clave derivada de la huella de tools + system, compartida por todas las
sesiones con ese prefijo) y `none` (no mandar clave y dejar el enrutado al backend). No se ha hecho
porque no hay todavía una medida contra OpenAI que diga cuál gana; cuando la haya, entra con su
escenario de eval, como el resto.

## Escenarios de eval

`evals/scenarios/cache/`. Con `--mock`, el modelo de guion simula una caché de prefijo ideal (ver
[`eval.md`](eval.md#caché-de-prompt)), así que los números son reproducibles.

| Escenario | Qué comprueba |
|---|---|
| `cache-repeated-system-prefix` | Dos sesiones del mismo proyecto desde carpetas distintas: la primera llamada de la segunda es templada y reutiliza lo anterior a `<env>` (las tools y las instrucciones base). |
| `cache-growing-multi-turn-context` | Tres turnos en una sesión (`followUps`): una sola llamada fría y ninguna rotura entre turnos. |
| `cache-tool-loop-prefix` | Seis llamadas en un turno agéntico: el prompt anterior es prefijo exacto del siguiente. |
| `cache-stable-toolset-order` | Un server MCP anuncia sus tools en otro orden en su segundo arranque: la segunda sesión reutiliza igual. |
| `cache-compression-cache-impact` | Una compresión a mitad de turno: menos tokens, una rotura con causa `compression` y ningún error. |
| `cache-compression-reuses-prefix` | Con `agent.compressionReusePrefix`, una compresión tras una lectura pequeña manda el historial tal cual y lee de caché casi toda su entrada. |
| `cache-compression-prefix-not-worth` | Con la opción, una compresión justo tras una lectura grande usa el digest: reutilizar dejaría más fuera de caché. |

Cada uno distingue la primera llamada fría de las templadas con `coldCalls` y `warmCalls`.

## Las preguntas que se pueden contestar

| Pregunta | Dónde mirar |
|---|---|
| ¿Qué porcentaje del prompt se reutiliza? | `cacheHitRate` (lo que dice el backend) y `prefixStability` (lo que permite Stratum), en `stratum stats`, en el pie de `/auditor` y en `eval`. |
| ¿Qué cambio rompió el caché? | La rotura y su causa en el paso de `/auditor`; «Roturas de caché» por causa en `stratum stats`; el criterio `cache_break` en un escenario. |
| ¿La compresión mejora tokens pero empeora el TTFT? | En la traza, la llamada posterior a «Contexto comprimido»: `uncachedPromptTokens` y TTFT frente a la anterior. `cache-compression-cache-impact` lo reproduce. |
| ¿Un reordenamiento del prompt mejora el acierto sin cambiar el éxito? | `stratum eval compare <antes> <después>`: `cacheHitRate` por escenario junto a `successRate`. |
| ¿Qué provider o modelo aprovecha mejor el mismo contexto? | La tabla «Modelos» de `stratum stats` (acierto y TTFT frío · templado por provider/modelo), o dos `eval run` del mismo grupo con `--provider` distinto. |

## Resultados medidos

Cada cambio de prompt se midió por separado con `stratum eval run --mock`, contra un baseline tomado
con la observabilidad ya puesta y el prompt sin tocar:

| Cambio | Escenario | Acierto de caché | Tokens sin caché | Estado |
|---|---|---|---|---|
| Orden canónico de las tools | `cache-stable-toolset-order` | 61,9 % → 74,3 % | 11,8 K → 7,9 K (−33 %) | **se queda** |
| Bloque `<env>` al final | `cache-repeated-system-prefix` | 70,2 % → 74,1 % | 9,0 K → 7,8 K | **revertido** |

El resto de escenarios no cambia con ninguno de los dos: mismos PASS, llamadas, tokens y errores.

El segundo se revirtió tras la validación live (ver [el system prompt](#2-system-prompt)): con
`<env>` de vuelta en su sitio, `cache-repeated-system-prefix` vuelve al 70,2 % y es el único
escenario cuyas métricas de caché se mueven. Con `<env>` al final, contra backends reales, la primera
llamada de una segunda sesión reutilizó 6 784 de 6 943 tokens (`glm5.3-flash`) y 7 381 de 7 385
(llama.cpp); ese es el beneficio al que se renuncia.

Lo que se probó y **no** se ha cambiado, porque no daba una mejora medible o porque tocaba el
comportamiento:

- Reordenar las tools para que un subagente comparta más con su padre: su toolset ya es un
  prefijo del toolset del padre (las tools de control se registran las últimas), y lo que rompe el prefijo
  es que la lista acaba antes, no el orden.
- Mover `# Read-only mode` o el perfil activo a la cola dinámica: solo se notaría al conmutarlos a
  mitad de sesión, y ahí la conversación se pierde igual porque va detrás del system prompt.
- Sacar las tareas abiertas del system prompt (ver arriba).

## Llamadas auxiliares

Stratum llama al modelo también fuera del loop del agente, y esas peticiones ocupan el backend y su
caché igual que las demás. Todas pasan por un único punto (`tracedCompletion`, `trace/llm-call.ts`)
que las anota en la traza con el mismo `ModelSpan` del loop y su **origen**:

| Origen | Quién la hace | Cuándo |
|---|---|---|
| `agent` | El loop del agente principal (`ReactLoop`) | Cada iteración de un turno. |
| `subagent` | El loop de un subagente | Cada iteración de una delegación; el paso cuelga del subagente. |
| `memory-extraction` | `extractAndStore` (`memory/extractor.ts`) | En segundo plano al cerrar un turno con `stop`, si `memory.autoExtract`. Con `memory.extractionModel`, ese modelo, pero solo si el provider activo es el por defecto. |
| `context-compression` | `ContextManager` (`agent/harness.ts`) | Antes de una iteración que supera el umbral, o con `/compact`. |
| `session-summary` | `SessionStore.save` (`session/store.ts`) | Al salir de `chat`, si la sesión tiene 5 turnos o más. |
| `session-memory-extraction` | `conversation/extract.ts` | M11: al compactar un trozo de conversación a la memoria de sesión (sesiones del daemon). |
| `session-memory-summary` | `conversation/extract.ts` | M11: el resumen narrativo de esa memoria de sesión. |
| `memory-dreaming` | `dream` (`memory/dreaming/dream.ts`) | M19: `stratum memory dream`, una pasada que revisa la memoria contra conversaciones recientes y **propone** cambios; nunca la escribe. |
| `side-question` | `StratumAgent.askSideQuestion` (`agent/side-question.ts`) | `/btw`: una pregunta lateral sin tools que no entra en la conversación. Lleva el historial, pero sin las definiciones de tools, que van antes en el prompt: su prefijo no coincide con el del loop y no hay que contar con la caché. |

Cada una queda con provider, modelo, inicio, primer token, fin, `usage`, uso de caché y estado, y se
registra aunque falle, se cancele, no produzca texto o no traiga `usage`. Instrumentarlas no cambia
la petición ni cuándo se hace: es el mismo `provider.complete(request)` de antes.

`/auditor`, el panel de Desktop, `stratum stats` y `stratum eval` dan el total («LLM calls») y el
desglose por origen: llamadas, tokens de entrada y de salida, leídos de caché, sin caché, TTFT medio,
duración y errores. Las cifras de caché de este documento siguen siendo las del loop; una llamada
auxiliar no entra en `cacheBreaks` ni corta la comparación entre dos llamadas del agente.

Y como la traza sabe cuándo empezó y acabó cada petición, da lo que hace falta para ver la
interferencia sin medir la cola del servidor: por cada llamada del loop, cuántas auxiliares había en
curso al empezar, cuánto de su espera coincidió con alguna (`overlappingAuxiliaryMs`) y cuánto
trabajo auxiliar acababa de pasar por el backend (`precedingAuxiliaryMs`); en agregado, el TTFT del
loop con y sin una auxiliar en vuelo. Las definiciones están en
[`eval.md`](eval.md#llamadas-al-llm-por-origen) y las cifras medidas, en
[`prompt-caching-live.md`](prompt-caching-live.md#llamadas-auxiliares-por-origen).

Lo que **no** es una llamada al LLM y por tanto no está en la traza: `GET /models` (descubrimiento
de modelos, ventana de contexto, health check del status bar) y `POST /embeddings` si hay
`memory.embeddingEndpoint`.

## Compresión que reutiliza el prefijo

`agent.compressionReusePrefix` (por defecto `false`). La compresión en línea de `chat`/`run` puede
mandar el historial **tal cual** —el mismo system, las mismas tools y los mismos mensajes que la
última petición del loop, con su `sessionId`— y añadir la instrucción al final, entre
`<context_compression_request>` (pegada al último `user` si el historial acaba en uno: nunca dos
`user` seguidos). Las tools van con `tool_choice: 'none'` (`CompletionRequest.toolChoice`): hacen
falta idénticas para no romper el prefijo, pero solo se quiere texto.

Solo se usa cuando sale a cuenta, y si no, el digest de siempre:

- mismo modelo (sin `compressorModel` distinto) y mismo provider que atendió al loop (tras un
  fallback, la caché es la de otro);
- la petición cabe en la ventana con 2 048 tokens para el resumen (el digest sí recorta);
- se sabe qué se mandó en la última petición (`ContextManager.recordSent`) y sigue siendo prefijo:
  el mismo system y el mismo último mensaje mandado en su sitio, las mismas tools y el mismo modelo;
- lo que quedaría **fuera** de caché —lo añadido desde esa petición más la instrucción— es menor
  que el digest entero. Son estimaciones del proxy por caracteres para decidir, no métricas.

Lo último descarta el caso típico: la compresión salta justo después de que un resultado grande de
tool entre en el historial, y eso es lo único que no está en caché, mientras que el digest lo
recorta a 1 500 caracteres. Medido con el guion (`stratum eval run --mock --group cache`):

| Escenario | Petición elegida | Entrada del resumen | Leída de caché | Sin caché |
|---|---|---|---|---|
| `cache-compression-reuses-prefix`, opción apagada | digest | 3 495 | 0 | 3 495 |
| `cache-compression-reuses-prefix` | historial tal cual | 22 292 | 20 549 | **1 743** |
| `cache-compression-prefix-not-worth` (salta tras una lectura grande) | digest | 1 003 | 0 | 1 003 |

Sin la heurística, ese último habría mandado 22 696 tokens con 5 041 sin caché: cinco veces más que
el digest. Si el backend **rechaza** la petición con prefijo (un error no reintentable, p. ej. un
400 por `tool_choice: 'none'`, o un resumen vacío), se resume con el digest; un fallo de red, un
5xx o el timeout no se reintentan con otra petición (Caso A de §12.4). La caché del guion es ideal;
contra llama.cpp no se cumple con todas las plantillas (abajo). Queda por ver si el resumen es igual
de bueno viendo el historial entero (ve las salidas completas, no recortadas).

### Medido contra llama.cpp (2026-10-28): la plantilla rompe el prefijo

llama.cpp `31385c9ce` con `Qwen3.5-9B-Q8_0` (`--jinja --parallel 1 -c 32768`) y un provider con
`contextWindow: 24576`. Se usó el escenario `cache-compression-reuses-prefix` con las lecturas
encadenadas: cada fichero dice cuál leer después, porque un modelo real lee los nueve en paralelo
en una ronda y entonces no queda nada antiguo que comprimir. Fila de `context-compression` de la
traza:

| Opción | Petición | Entrada | Leída de caché | Sin caché | Salida | Duración |
|---|---|---|---|---|---|---|
| apagada | digest | 2,2K | 0 | **2,2K** | 2,6K | 61 s |
| encendida | historial tal cual | 17,1K | 8,2K | **8,9K** | 99 | 6,7 s |

La heurística eligió el prefijo creyendo que casi todo estaba en caché, pero llama.cpp solo
reutilizó el system, las tools y el primer mensaje (`f_sim_best = 0.479` en su log): quedó
**cuatro veces más** entrada sin caché que con el digest. La duración no se debe a la caché: la
diferencia es la salida, porque con el digest Qwen razonó 2,6K tokens antes de resumir.

**Causa, comprobada con `POST /apply-template`.** La plantilla de Qwen3.5 añade un bloque
`<think>\n\n</think>` vacío a cada turno del asistente que va **detrás del último mensaje de
usuario**. La instrucción de compresión entra como un `user` nuevo, así que esos bloques
desaparecen y el prompt diverge en el primer turno del asistente. `tool_choice: 'none'` no cambia
cómo se pintan las tools. El cliente no puede verlo: lo que manda sí es prefijo, pero lo que el
servidor tokeniza no.

Con la instrucción pegada al **último resultado de tool**, en lugar de en un `user` nuevo, el
prompt renderizado comparte el 96,5 % con el del loop y solo diverge al final. **Descartado**
(2026-10-28): pondría una instrucción del runtime dentro de un resultado de tool, que es un canal de
datos no fiable (la misma frontera por la que el steering va como bloque propio), a cambio de un
beneficio pequeño en una opción opt-in.

Conclusión: `agent.compressionReusePrefix` **sigue apagada por defecto**. Activada, en un backend
cuya plantilla depende de la posición del último `user` (Qwen3 y derivados), empeora lo que
pretende mejorar. La comprobación de «sigue siendo prefijo» de `prefixRequest` mira los mensajes,
no el prompt renderizado.

No aplica a la memoria de sesión de M11: su extractor necesita cada mensaje etiquetado con su id
para la procedencia, y eso cambiaría el prefijo.

## Siguiente trabajo

Nada de esto está implementado.

### Reducir la interferencia de las llamadas auxiliares

Con las llamadas auxiliares a la vista, lo siguiente es decidir qué hacer con ellas: cuándo lanzar
la extracción de memoria (hoy, justo al cerrar cada turno, compite con el arranque del siguiente),
si debe ir a otro modelo o endpoint, o esperar a que el backend quede libre. Este trabajo no cambia
nada de eso a propósito: primero la medida. Tampoco hay todavía tolerancias de `eval compare` para
las métricas auxiliares; se fijarán con datos reales.

### Estrategia de cache key

Ver [Capacidades por provider](#capacidades-por-provider): `prompt_cache_key` es hoy siempre el id
de sesión; `session | prompt | none` queda pendiente de una medida contra un backend que lo use.

## Limitaciones

- **Validación contra un backend real.** Las cifras de una sesión de varios turnos contra llama.cpp,
  cruzadas con el log del propio servidor, están en [`prompt-caching-live.md`](prompt-caching-live.md).
- **El TTFT incluye la cola del servidor.** La extracción automática de memoria y el compresor de
  contexto llaman al modelo fuera del loop: no están en la traza, y en un servidor de un solo slot
  retrasan el primer token de la llamada siguiente aunque su caché esté intacta.
- **El orden tools → system → conversación es un modelo.** Es el de Anthropic y el del modelo de
  guion; las plantillas de chat de algunos modelos locales incrustan las tools dentro o después del
  system. `prefix.sharedChars` y el guion miden con ese orden; lo que reutiliza un backend real es lo
  que diga su `usage`.
- **La caché del guion es ideal**: sin TTL, sin tamaño mínimo de prefijo, sin desalojos, y comparte
  entre todas las peticiones del escenario. Es la cota de lo reutilizable, no una predicción.
- **Las roturas dependen de que el backend reporte caché.** Sin ese dato solo queda
  `prefixStability`.
- **`cacheBreaks` infracuenta, a propósito.** Solo ve pérdidas respecto a lo que el backend ya
  había servido. Una reescritura temprana del prompt (una compresión cuando la caché aún leía
  poco) puede desperdiciar caché recién escrita sin que lo leído baje: no se marca, porque no se
  puede demostrar. Con un backend que reportase de forma fiable lo que escribe en cada llamada
  se podría afinar; hoy solo lo hace Anthropic y no está verificado aquí.
- **La llamada del compresor de contexto, por defecto, no reutiliza el prefijo del loop**: se manda
  como un único mensaje `user` con un digest del historial, sin system ni tools (y puede ir a
  `compressorModel`). Está en la traza (origen `context-compression`), así que su coste se ve, pero en
  un servidor de un solo slot desplaza la caché del loop. Con `agent.compressionReusePrefix` (ver
  [Compresión que reutiliza el prefijo](#compresión-que-reutiliza-el-prefijo)) puede mandar el
  historial tal cual, solo cuando sale a cuenta. La memoria de sesión de M11 sigue con su digest.
- **`explicitBreakpoints` y `sessionAffinity` no se han probado contra un backend real**: la forma
  de la petición está cubierta por tests, pero no hay verificación de extremo a extremo con
  Anthropic ni con SGLang. Por eso son opt-in.
- **El TTFT del guion es un retardo simulado** (0,03 ms por token no cacheado, tope 400 ms) más el
  ruido del equipo: sirve para ejercitar la comparación, no para medir un backend.
