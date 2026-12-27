# Tokens del primer turno de código con Qwen4

El motor construyó 4220 tokens de instrucciones (47,6 %) y 4588 de herramientas
(51,8 %). La pregunta y su formato base sumaron 55 (0,6 %). El proveedor declaró
8863 tokens tanto en la sesión real como en la reconstrucción. La primera medición
dio 8859, con cuatro tokens menos en Environment. [Datos y bytes](benchmark-prompt-qwen4.json).

El escenario reproduce el [benchmark de latencia](benchmark-startup.md) en Windows
con un proyecto y HOME temporales, solo lectura, sin plugins ni MCP. La CLI sirve
de cliente para observar la petición del motor. El resultado depende del perfil,
las herramientas activas y la plantilla del modelo. No se extrapola a los modos
de asistente de Desktop ni de Dot.

## System prompt

| Sección en orden de envío | Tokens | Porcentaje del sistema |
| --- | ---: | ---: |
| Introduction | 81 | 1.9% |
| Identity | 115 | 2.7% |
| Tone and style | 661 | 15.7% |
| Proactiveness | 131 | 3.1% |
| Following conventions | 219 | 5.2% |
| Code style | 17 | 0.4% |
| Doing tasks | 298 | 7.1% |
| Tool usage policy | 184 | 4.4% |
| Code References | 81 | 1.9% |
| Language | 171 | 4.1% |
| Model | 23 | 0.5% |
| Environment | 122 | 2.9% |
| Shell | 119 | 2.8% |
| Long-term memory | 628 | 14.9% |
| Read-only mode | 183 | 4.3% |
| Browser | 142 | 3.4% |
| Asking the user | 196 | 4.6% |
| Work routing | 560 | 13.3% |
| Skills | 212 | 5.0% |
| Agent profiles | 77 | 1.8% |
| **Total** | **4220** | **100%** |

## Herramientas

| Nombre | Con esquema mínimo | Coste adicional de los parámetros | Total |
| --- | ---: | ---: | ---: |
| `exec` | 349 | 331 | 680 |
| `todo` | 189 | 310 | 499 |
| `read_file` | 261 | 103 | 364 |
| `question` | 140 | 168 | 308 |
| `get_job_output` | 118 | 169 | 287 |
| `grep` | 157 | 108 | 265 |
| `delegate_task` | 105 | 145 | 250 |
| `glob` | 143 | 66 | 209 |
| `web_fetch` | 141 | 66 | 207 |
| `browser_navigate` | 116 | 85 | 201 |
| `list_directory` | 109 | 76 | 185 |
| `recall_decisions` | 92 | 76 | 168 |
| `web_search` | 88 | 74 | 162 |
| `get_job_status` | 71 | 78 | 149 |
| `read_skill` | 80 | 44 | 124 |
| `list_jobs` | 67 | 38 | 105 |
| `cancel_job` | 56 | 46 | 102 |
| `browser_snapshot` | 85 | 4 | 89 |
| `browser_screenshot` | 78 | 4 | 82 |
| `browser_console` | 61 | 4 | 65 |
| Plantilla compartida | 87 | 0 | 87 |
| **Total** | **2593** | **1995** | **4588** |

## Método y límites

Desde stratum-cli, tras compilar, ejecutar `node scripts/tui/benchmark-prompt.mjs litellm`.
Se usa el proveedor del perfil global. Con estas 20 secciones y 20 herramientas se
hacen 64 consultas reales, incluida la inicial. Las 63 de conteo limitan la salida
a un token y leen `usage.prompt_tokens`. La captura temporal incluye el cuerpo de
la petición, se elimina al cerrar la TUI y no se incluye en el informe.

Se mide cada incremento en el orden original manteniendo la misma pregunta. La
introducción incluye el coste de abrir el mensaje de sistema. Se estima la plantilla
común de herramientas comparando glob sola con el incremento que supone después
de read_file. Para cada herramienta se conserva el nombre y la descripción y se
sustituyen los parámetros por un objeto vacío. La diferencia incluye propiedades,
restricciones y sus descripciones. El coste marginal depende del orden y de cómo
el proveedor serializa el esquema. La suma de los bloques coincide con el total
sin residuo. Los recuentos de tokens no miden por sí solos el ahorro de latencia.

## Ensayo de descripciones breves con Qwen4

Se conservaron las descripciones originales. Las cuatro variantes finales ahorran
tokens y empeoran al menos una llamada. [Resultados por caso](benchmark-tool-selection.json).
Los recuentos se refieren al bloque de herramientas en solo lectura. Los aciertos
comparan la primera respuesta y sus argumentos, sin ejecutar las llamadas sugeridas.

| Variante | Tokens | Ahorro | Original | Variante |
| --- | ---: | ---: | ---: | ---: |
| Ocho descripciones | 4065 | 523 | 11/11 | 9/11 |
| Siete, manteniendo exec original | 4100 | 488 | 10/11 | 9/11 |
| Ocho, indicando booleano JSON en exec | 4076 | 512 | 10/11 | 9/11 |
| Solo read_file, glob y grep | 4290 | 298 | 11/11 | 9/11 |

Las ocho herramientas fueron read_file, glob, grep, list_directory, web_fetch,
web_search, todo y exec. En la variante de archivos el modelo acertó el comando y
el destino pero pasó background como cadena en lugar de booleano para npm test
en modo normal y git status en solo lectura. El esquema exige un booleano. También
hubo fallos con el original en algunas rondas. Estas muestras detectan riesgo y
no demuestran causalidad ni una tasa estable de error.

El primer piloto (9/10 en ambos) pedía npm test en solo lectura, donde los scripts
están bloqueados. Se trasladó esa pregunta a modo normal y se añadió git status
en solo lectura. Un segundo piloto (10/11 y 9/11) tenía tres preguntas con tildes
mal codificadas. Ambos se guardan aparte de las cuatro corridas de la tabla.

### Repetición

El [parche experimental](benchmark-tool-descriptions.patch) contiene únicamente
la variante de archivos, sin aplicar. Para comparar dos builds completos desde
stratum-cli, usar `node scripts/tui/benchmark-tool-selection.mjs dist-before/index.js dist/index.js litellm`.
Se hacen cuatro capturas del primer turno con perfiles temporales y 22 consultas
reales a temperatura cero, alternando el orden. Se verifica la igualdad de las
definiciones salvo la descripción y se reutiliza el mismo mensaje de sistema por
pareja. El script devuelve código 1 ante cualquier fallo, incluido el original.
No mide la ejecución ni el resultado final de tareas de varios turnos.

### Repetición con la suscripción de Nan

Se comparó solo la variante de archivos con los mismos casos y validaciones.
[Resultados individuales de Nan](benchmark-tool-selection-nan.json).

| Modelo | Original | Compacta | Ahorro en cada caso |
| --- | ---: | ---: | ---: |
| qwen4-35b-a3b | 11/11 | 11/11 | 298 tokens |
| qwen4-max | 11/11 | 11/11 | 298 tokens |

En los dos modelos, ambos casos de exec devolvieron background como booleano.
Para repetir, sustituir el argumento final litellm por `nan qwen4-35b-a3b` o
`nan qwen4-max`. Solo se cambia el modelo en la configuración temporal del ensayo.
Una ronda por modelo no garantiza que el resultado se mantenga con otros prompts.
El alias qwen4 de LiteLLM no identifica por sí solo el mismo backend que Nan.
