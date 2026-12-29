<div align="center">
  <img src="https://raw.githubusercontent.com/choruzo/CLI/main/assets/banner.png" alt="STRATUM" width="640" />
</div>

<div align="center">

[![npm](https://img.shields.io/npm/v/stratum-cli?style=flat-square&color=F5A623&labelColor=111111)](https://www.npmjs.com/package/stratum-cli)
[![node](https://img.shields.io/badge/node-22+-F5A623?style=flat-square&labelColor=111111&logo=node.js&logoColor=F5A623)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-Apache--2.0-F5A623?style=flat-square&labelColor=111111)](https://github.com/choruzo/CLI/blob/main/LICENSE)

**Agente CLI extensible · Provider-agnostic · Local-first**

</div>

---

Stratum es un agente de línea de comandos construido sobre un loop **ReAct** (Reason → Act → Observe), con **plan-and-execute**, **subagentes** y **SSH nativo**. Funciona con cualquier API OpenAI-compatible: Ollama, llama.cpp, vLLM, LiteLLM y OpenAI nativo. No requiere ninguna cuenta ni API key propietaria.

## Instalación

Requiere **Node.js 22 o superior**.

```bash
npm install -g stratum-cli
stratum --help
```

También puedes ejecutarlo sin instalar:

```bash
npx stratum-cli chat
```

## Inicio rápido

```bash
# 1. Apunta Stratum a tu backend (asistente interactivo)
stratum provider add

# 2. Genera STRATUM.md con el contexto del proyecto
stratum init

# 3. Sesión interactiva
stratum chat

# ...o una tarea one-shot
stratum run "Analiza ./src y resume la arquitectura"

# ...o modo plan-and-execute (planifica, aprueba, ejecuta)
stratum run --plan "Refactoriza el módulo de autenticación"
```

## Capacidades

| Área | Detalle |
|---|---|
| Loop ReAct + streaming | Iteraciones con tool calls, compresión de contexto automática |
| Provider router | Fallback automático entre providers, health check en background, `/provider` en sesión |
| Tools built-in | `read_file`, `write_file`, `edit_file`, `glob`, `list_directory`, `grep`, `exec`, `web_search`, `web_fetch`, `question` |
| SSH nativo | `exec` con `target: "ssh:<alias>"`, `ssh_upload`, `ssh_download` sobre `ssh2` — nunca invoca el binario `ssh` del sistema |
| [Diagnóstico de incidentes](docs/diagnosis.md) | Sistema, GPU, servicios, red, logs, Docker, Podman y Kubernetes. Histórico y post mortem en `.stratum/incidents/` |
| Confirmación destructiva | Interactiva en `chat`, readline en `run`, deny automático sin TTY |
| Cliente MCP | Arranque lazy/eager, heartbeat, backoff, carpeta gestionada `~/.stratum/mcp/` |
| Memoria en 3 capas | `STRATUM.md` · `decisions.json` · índice semántico `vectors.db` |
| Plan & Execute | Planificación en 3 fases con aprobación interactiva y persistencia incremental |
| Multi-agente | `delegate_task`, perfiles markdown, ejecución paralela acotada, árbol vivo e inspector `/subagents` |
| Sesiones persistentes | `list`, `resume`, `delete`, `prune` |

## Configuración

### Razonamiento por modelo

Desde 0.19.0, define `reasoningEffort` en la entrada del modelo si el proveedor
admite `reasoning_effort`. Sin este ajuste se conserva el comportamiento del servidor.
Los valores admitidos por Stratum son `none`, `minimal`, `low`, `medium`, `high` y
`xhigh`. Usa un valor compatible con el modelo. Ejemplo para un proveedor
`local` ya configurado y un modelo llamado `qwen4`

```bash
stratum config set provider.providers.local.models.qwen4.reasoningEffort medium --global
stratum config unset provider.providers.local.models.qwen4.reasoningEffort --global
```

El primer comando activa el ajuste y el segundo lo retira.

### Archivo de configuración

`stratum init` y `stratum provider add` crean la configuración por ti. También puedes escribir `.stratumrc.json` a mano en la raíz del proyecto:

```json
{
  "provider": {
    "default": "local-ollama",
    "providers": {
      "local-ollama": {
        "type": "openai-compatible",
        "baseUrl": "http://localhost:11434/v1",
        "model": "qwen2.5-coder:32b",
        "apiKey": "ollama",
        "contextWindow": 32768
      }
    }
  }
}
```

> Las variables `${VAR_NAME}` se expanden desde el entorno al cargar la config.
> `contextWindow` debe reflejar el contexto **real** de tu servidor — un valor incorrecto degrada la calidad de `stratum init`.
> Si un modelo local contesta sin buscar o se inventa datos, puede que tu servidor lo ejecute sin razonar. Pídelo por modelo, dentro del provider: `"models": { "qwen4": { "reasoningEffort": "medium" } }` (`none`, `minimal`, `low`, `medium`, `high` o `xhigh`). Se envía como `reasoning_effort`; sin declararlo no se manda nada. Tarda más.
> El ejemplo completo con todas las secciones está en [`.stratumrc.json.example`](https://github.com/choruzo/CLI/blob/main/stratum-cli/.stratumrc.json.example).

### Hosts remotos (SSH)

Los targets `ssh:<alias>` de `exec` y las tools `ssh_upload`/`ssh_download` **solo existen si defines un inventario** — sin sección `ssh`, el modelo ni siquiera los ve. El agente se refiere a los hosts **solo por su alias**; las credenciales nunca pasan por el modelo.

```json
{
  "ssh": {
    "hosts": {
      "bastion": { "host": "bastion.example.com", "user": "javi", "privateKey": "~/.ssh/id_ed25519" },
      "prod-web": { "host": "192.168.1.10", "user": "javi", "privateKey": "~/.ssh/id_ed25519", "jumpHost": "bastion", "confirmAll": true }
    }
  }
}
```

La primera conexión muestra el fingerprint y pregunta (TOFU); después verifica en silencio contra `~/.stratum/known_hosts.json`. Si la host key cambia, la conexión se **aborta siempre** — no hay override interactivo. Cada comando que ejecuta el agente, local o remoto, queda registrado en `~/.stratum/logs/exec-audit.jsonl` (`tools.auditLog`).

> **Sobre la detección de comandos destructivos:** es una red de seguridad blanda contra descuidos del modelo, no un control real — un `base64 -d | sh` la esquiva sin esfuerzo. La defensa de verdad en hosts de producción es `confirmAll: true`.

> **`git push` pide confirmación.** Un push cambia estado remoto que afecta a terceros: en `chat` se pregunta y en `run` sin terminal se deniega. Un push forzado (`--force`, `--force-with-lease`, `git push origin +main`…) se confirma siempre, también con `--allow-destructive`. Para que el agente publique sin preguntar: `"tools": { "guardedCommands": { "gitPush": "allow" } }`.

### Dependencias opcionales

La búsqueda semántica de memoria (capa 3) usa `@xenova/transformers`, `better-sqlite3` y `sqlite-vec`, declaradas como `optionalDependencies`. Si su compilación nativa falla o las omites, Stratum **sigue funcionando**: el índice degrada a una búsqueda brute-force en JS y `decisions.json` nunca se pierde.

### Investigar un incidente sin aplicar cambios

```sh
stratum run --diagnose "El servidor ssh:prod-web va lento desde esta mañana. Investiga portal.service sin modificar nada."
stratum run --diagnose "local Investiga el pod Kubernetes portal-0 en el namespace ops. Contrasta los reinicios con los eventos y los logs anteriores. Redacta el post mortem."
stratum run --diagnose "En ssh:prod-web fallan el portal y la cola. Investiga en paralelo, compara con incidentes anteriores y redacta el post mortem."
stratum run --diagnose "portal.service en ssh:web depende de stock.service en ssh:db. Investiga los errores del portal, redacta el post mortem y, si hay una causa comprobable, propón una reparación con reversión sin ejecutarla."
stratum incidents list
```

La CLI activa la política de solo lectura y guarda el informe en `.stratum/incidents/` del proyecto local. En chat, usa `/profile infra` y `/diagnose <síntoma y destino>`. Para investigar el equipo actual, indica `local`. La [guía de diagnóstico](docs/diagnosis.md) explica cómo verificar la evidencia, reanudar una investigación y [comprobar la recuperación local o por SSH](docs/diagnosis.md#seguimiento-de-servicios-contenedores-y-pods).

Al pedir otro post mortem en el mismo proyecto, Stratum [compara los incidentes](docs/diagnosis.md#memoria-aplicada-al-razonamiento) y sugiere qué medir primero. Si dos intervenciones funcionaron en ocasiones anteriores, contrasta las condiciones actuales antes de destacar una para revisión. Puedes excluir el archivo añadiendo «sin usar la memoria de incidentes».

## Comandos

```
stratum chat                            Sesión interactiva
stratum chat --resume <id>              Reanuda una sesión guardada
stratum run "<tarea>"                   Tarea one-shot
stratum run --plan "<tarea>"            Modo plan-and-execute
stratum run --diagnose "<síntoma>"      Diagnóstico de solo lectura con informe local
stratum incidents list                   Informes recientes y soluciones anteriores
stratum incidents verify --help          Seguir la recuperación de un servicio, contenedor Docker o pod
stratum incidents watch --help           Seguir una carga en primer plano o reanudar una serie
stratum incidents memory <id>            Consultar comprobaciones e intervenciones anteriores
stratum incidents report <id> --save     Exportar el post mortem con intervenciones y recaídas
stratum incidents resolve --help         Registrar una solución ya verificada por el operador
stratum run "<tarea>" --then "<otra>"   Turnos siguientes en la misma sesión (repetible)
stratum run --allow-destructive "..."   Aprueba tools destructivas automáticamente
stratum run --deny-destructive "..."    Deniega tools destructivas automáticamente
stratum init [--force] [--dry-run]      Genera/actualiza STRATUM.md
stratum config get|set <clave> [valor]  Lee/escribe configuración
stratum sessions list|resume|delete|prune   Gestión de sesiones
stratum memory list|search|forget       Gestión de la memoria de decisiones
stratum mcp list|install [server]       Servidores MCP
stratum providers                       Providers configurados
stratum ssh list [--offline|--os]      Inventario SSH y sistema operativo opcional
stratum ssh add|remove|trust <alias>   Gestionar alias y confianza de claves
stratum logs path|tail [n]              Fichero de logs (bug reports)
stratum auditor [sessionId]             Visor de trayectoria de una sesión
stratum eval run [--mock] [ids...]      Ejecuta escenarios y los puntúa desde la traza
stratum eval run --repeat 3 <id>        Exige que pasen las tres repeticiones
stratum doctor                          Diagnóstico del asistente y sus servicios
stratum voice status                    Modelo y dispositivo de transcripción
stratum box status                      Estado de la caja del asistente
stratum connectors list                 Catálogo y estado de los conectores
stratum plugin list                     Plugins disponibles
stratum eval baseline save [nombre]     Guarda una ejecución como referencia con nombre
stratum eval compare <base> [head]      Regresiones entre dos ejecuciones (exit 1 si las hay)
stratum stats [--days n]                Estadísticas locales de tus sesiones
stratum daemon run|start|stop|status    Plano de control local (stratumd)          [beta]
stratum ps [--json] [--watch]           Sesiones vivas que conoce el daemon        [beta]
stratum approvals list|approve|deny|answer|set-key   Lo que esperan las sesiones   [beta]
stratum run --background "tarea"       Iniciar en stratumd y devolver los identificadores
stratum chat --daemon                  Chat alojado en stratumd desde el inicio
stratum detach <id> · attach <id>       Pasar una sesión de chat al daemon y retomarla [beta]
```

Con `stratumd` en marcha, `chat` y `run` se publican en él y se pueden seguir, pausar y aprobar
desde otra terminal o desde **Stratum Dot** (app de escritorio, pre-release). Sin daemon, nada
cambia. Protocolo y modelo de amenaza: [`docs/protocol.md`](https://github.com/choruzo/CLI/blob/main/docs/protocol.md).

`stratum eval` y `stratum stats` trabajan solo con las trazas locales (sin telemetría): formato de
escenarios, métricas y uso en [`docs/eval.md`](docs/eval.md).

Las mismas trazas miden la **caché de prompt** del backend: acierto, tokens servidos de caché,
llamadas frías y templadas, TTFT de cada clase y qué cambio rompió el prefijo. Cómo se ordena el
prompt para aprovecharla, qué la invalida y qué admite cada provider está en
[`docs/prompt-caching.md`](docs/prompt-caching.md).

Dentro de `stratum chat`:

```
/plan <tarea>                Inicia el modo plan-and-execute
/subagents                   Inspector de transcripts de subagentes
/provider <name>             Cambia de provider en la sesión activa
/model                       Selecciona modelo (descubrimiento en vivo)
/memory list|search|forget   Memoria de decisiones desde el chat
/tools                       Herramientas integradas, MCP y de plugins
/plugins                     Plugins cargados, herramientas, comandos y avisos
/reasoning [nivel]           Selector de esfuerzo de razonamiento del modelo activo
/theme <nombre>              classic, ocean, orchid o light
/context live                Muestra u oculta el panel de contexto en directo
/sessions resume <id>        Guarda la sesión y abre la elegida en la misma terminal
/context · /compact · /clear Gestión del contexto de la conversación
/desktop                     Continuar la sesión en Desktop → Código
/detach                      Pasa la sesión viva a stratumd (sigue sin esta terminal)  [beta]
```

### Dejar el trabajo en segundo plano

Para cerrar la terminal mientras el agente trabaja, arranca la tarea en `stratumd` desde el directorio del proyecto.

```bash
stratum run --background --read-only "Analiza @src/index.ts y resume sus dependencias"
stratum ps
stratum attach <id>
```

`-b` equivale a `--background`. La orden termina cuando el daemon acepta el turno. `--output-format json` devuelve `sessionId`, `runId`, `host` y `status`. El resultado llega a la sesión. Si el agente pide permiso o presenta un plan, queda a la espera de una respuesta en un cliente con permisos.

Para una conversación interactiva usa `stratum chat --daemon`. Abre el cliente ligero de `attach`, con ayuda en `/help`. `/quit` desconecta ese cliente incluso durante un turno. `stratum chat --daemon --resume <id>` recupera una sesión del daemon con sus propios ajustes. `stratum attach <id>` se conecta a una sesión viva.

Si ya estás en el chat local, espera a que acaben el turno y los trabajos pendientes. Escribe `/desktop` o `/detach`. Se inicia el daemon si hace falta y, cuando acepta el traspaso, el chat local sale. Abre **Desktop → Código** y selecciona la conversación de la terminal. Se conserva el identificador, la carpeta y el historial. No hace falta copiar ni importar nada. El traspaso no abre la ventana de Desktop.

El daemon usa su entorno y sus plugins. Las variables, los procesos y las decisiones temporales de la terminal se quedan en ella. Para plugins de proyecto en el daemon, guarda primero una decisión con `stratum plugin trust`. Cerrar el cliente deja el trabajo en marcha. Apagar el daemon o el equipo interrumpe los turnos activos.

### Referencias y preferencias

Escribe `Revisa @src/main.ts` o `Compara @"mis notas.md" con @README.md`. Usa ↑ y ↓ para elegir un fichero y Tab para completar la referencia. Esc cierra las sugerencias y Retroceso justo después de completar retira la referencia entera. Al principio del mensaje, `@perfil tarea` sigue delegando en el perfil. Con `@./nombre` puedes elegir un fichero que se llame igual.

El chat envía al modelo las rutas verificadas del proyecto, hasta doce distintas por mensaje. Para ver el contenido el agente usa `read_file` con sus permisos y filtros habituales. Los correos, las rutas inexistentes y los paquetes sin un fichero local coincidente quedan como texto. La búsqueda de sugerencias omite enlaces simbólicos, rutas sensibles, dependencias y directorios de compilación.

`/reasoning` consulta `/models` y permite elegir con las flechas y Enter. También puedes escribir `/reasoning high`. Se respeta la lista de niveles del servidor cuando está disponible. Si anuncia `reasoning_effort` sin enumerar valores, verás las opciones de Stratum y un aviso. El servidor puede admitir solo algunas. Cuando el catálogo solo da el identificador, Stratum también reconoce la configuración explícita `provider.providers.<alias>.models.<id>.reasoningEffort`. Si falta información, se conserva el valor actual. El cambio se limita al proveedor y modelo del agente de esta sesión. `/reasoning default` recupera la configuración inicial o deja decidir al servidor. `none` solicita desactivar el razonamiento en los modelos que lo admiten.

El tema se guarda en `tui.theme`. `light` aclara el fondo predeterminado y respeta un fondo personalizado. El panel `/context live` muestra el reparto estimado de tokens y el umbral de compresión. Al cambiar de sesión se renuevan el historial, los permisos, la traza y el identificador publicado en `stratumd`. Termina los trabajos en curso antes de cambiar.

### Instalar y gestionar plugins

```bash
stratum plugin add <paquete-npm>
stratum plugin list
stratum plugin update [id]
stratum plugin remove <id>
```

El id se obtiene del nombre, quitando el scope npm y el prefijo `stratum-plugin-`. Por ejemplo, `@equipo/stratum-plugin-revision` se gestiona como `revision`. `update` respeta la versión o etiqueta solicitada al instalar. La CLI omite los scripts de instalación y guarda la versión resuelta y la integridad del paquete. Solo `add` y `update` instalan dependencias. Los cambios se aplican con `/plugins reload` o al abrir otra sesión.

En el chat local, `/plugins` muestra el estado, `/plugins disable <id>` suspende las contribuciones de un plugin y `/plugins enable <id>` las reactiva durante la sesión. Suspender un plugin no revierte código que ya se ejecutó. Usa `--no-plugins` para evitar su carga desde el inicio.

Un paquete puede incluir `skills/<nombre>/SKILL.md`, `agents/<nombre>.md` y `commands/<nombre>.md` sin JavaScript. Tus skills y perfiles prevalecen sobre los de los paquetes y los del proyecto tienen la última palabra. Para crear `/revisar` sin instalar nada, guarda este texto en `~/.stratum/commands/revisar.md`.

```markdown
---
description: Revisa un fichero y señala riesgos
---
Revisa $ARGUMENTS y propón pruebas para los cambios que sugieras.
```

Prueba `/revisar @src/index.ts`. Los argumentos se insertan como texto sin ejecutar el shell. Los nombres de comandos nativos están reservados.

### Plugins y paneles durante el chat

| Comando | Uso |
|---|---|
| `/plugins reload [id]` | Vuelve a cargar los registros, el prompt, las skills y los perfiles entre turnos. Sin id incluye las plantillas y descubre altas y bajas. |
| `/plugins watch` | Activa o detiene la vigilancia de archivos en esta sesión. El chat espera a que acabes de escribir y el agente quede libre. |
| `/plugins info <id>` y `/plugins errors` | Muestra la procedencia, los registros, los tiempos y los errores de carga o ejecución. |
| `/panels` | Elige con ↑↓, fija u oculta con Espacio, abre el detalle con Enter y vuelve con Esc. |
| `/panel pin <id>` y `/panel hide <id>` | Controla `git`, `context`, `agents`, `jobs`, `sessions` y los paneles de plugins. |
| `/layout compact`, `/layout split` y `/layout reset` | Pliega, muestra la barra lateral o quita los paneles fijados. La barra se pliega automáticamente por debajo de 100 columnas o 18 filas. |

La recarga conserva la conversación y las suspensiones de la sesión. Si falla la importación o el inicio de una versión nueva, se mantiene la anterior siempre que siga autorizada. Los plugins de un proyecto comparten una huella y se vuelven a comprobar en conjunto. La vigilancia omite el código modificado hasta que revises su huella con `/plugins reload`. Cambia de perfil con `/agent off` antes de recargar si usas un perfil aportado por un plugin.

Desde este directorio puedes probar el [ejemplo Docker](examples/plugins/docker.mjs) con `node dist/index.js chat --plugin ./examples/plugins/docker.mjs`. Escribe `/panel pin docker` para ver los contenedores y `/docker` para consultar sus registros. Necesitas Docker en el PATH y acceso al motor.

### Paneles y comandos en Desktop Código

En una sesión de código alojada en `stratumd`, abre **Extensiones** en la barra lateral o escribe `/panels`. Despliega un panel para actualizarlo mientras esté visible. Ejecuta los comandos con sus argumentos desde esa vista o escribiendo `/` en el chat. `/plugins` muestra el montaje de la sesión.

Para compartir el ejemplo Docker con Ink, configura `plugins.entries.docker.path` en `~/.stratum/.stratumrc.json` con la ruta absoluta de `examples/plugins/docker.mjs` y abre una sesión nueva. El daemon necesita acceso a Docker. Para plugins de proyecto, revisa su código y guarda la autorización con `stratum plugin trust`. El traspaso con `/desktop` conserva la conversación. Los argumentos locales `--plugin` y la autorización temporal se quedan en la terminal.

Los selectores, formularios y visores se generan con la misma API. Esc cancela el comando. Si devuelve `{ prompt }`, Desktop muestra el texto antes de enviarlo y espera a que pulses **Enviar al agente**. Las confirmaciones de un plugin solo contestan a ese plugin.

### Sesiones en vivo

En el chat local, `/sessions live` abre las sesiones que publica `stratumd`. Elige con ↑↓ y pulsa Enter para seguir la conversación. Usa **P** para solicitar la pausa en el próximo punto seguro, **R** para reanudar y **Esc** para volver. La sesión local conserva su historial y su directorio.

En el detalle, **I** envía una indicación al turno en curso o inicia otro en una sesión del daemon. **B** pasa las ejecuciones locales compatibles a segundo plano. **J** abre las tareas y **X** pide confirmar la cancelación de la seleccionada. **A** abre una aprobación, un plan o una pregunta pendiente. La clave de aprobador se escribe en un campo enmascarado para esa operación. Las solicitudes restringidas al origen se resuelven allí.

### Autorizar plugins de proyecto

El proyecto puede incluir `.stratum/plugins/`, entradas `plugins.entries` con rutas bajo esa carpeta y plantillas en `.stratum/commands/`. Antes de confiar, revisa el código y sus dependencias. Los plugins tienen los permisos del proceso de Stratum.

- `chat` y `run` locales ofrecen confiar, saltar o denegar. Sin terminal se omiten los recursos sin autorización.
- `stratum plugin trust` guarda la autorización de la versión actual. `stratum plugin untrust` recuerda el rechazo. Un cambio en los archivos, las dependencias o la sección de plugins invalida la decisión.
- `--trust-project-plugins` autoriza solo una invocación local. `stratum init` y los asistentes embebidos permanecen sin plugins.
- Los módulos de proyecto requieren un Node con `module.registerHooks` (22.15+ en la rama 22). Se rechazan enlaces simbólicos y rutas fuera de la carpeta de plugins. El límite es de 20 000 ficheros y 128 MiB por proyecto.

### Crear un plugin

Guarda este ejemplo como `saludo.mjs` y arranca `stratum chat --plugin ./saludo.mjs`. Escribe `/saludo Ana`. El comando contesta en local. El agente también puede invocar `plugin__ejemplo__saludar`.

```js
/** @type {import('stratum-cli/plugin').StratumPlugin} */
export default {
  id: 'ejemplo',
  apiVersion: 1,
  setup(api) {
    api.registerCommand('saludo', {
      description: 'Saludo local',
      handler: nombre => ({ text: `Hola, ${nombre || 'mundo'}` }),
    });
    api.registerTool({
      name: 'saludar',
      description: 'Saluda por nombre',
      parameters: { type: 'object', properties: { nombre: { type: 'string' } }, required: ['nombre'] },
      execute({ nombre }) {
        if (typeof nombre !== 'string') throw new Error('Falta el nombre');
        return `Hola, ${nombre}`;
      },
    });
  },
};
```

El plugin ejecuta código dentro del proceso. Usa solo código de confianza. También puedes instalar el fichero en `~/.stratum/plugins/` o desactivar la carga con `--no-plugins`. Los autores pueden importar el tipo `StratumPlugin` o la función `definePlugin` desde `stratum-cli/plugin`. Los comandos pueden devolver `{ prompt }` para iniciar un turno. La API incluye `addPromptBlock`, `notify`, `dataDir` y el hook `compaction.context` para resúmenes en línea.

## Enlaces

- **Código y documentación:** [github.com/choruzo/CLI](https://github.com/choruzo/CLI)
- **Roadmap y especificaciones:** [`STRATUM_PROJECT_DEFINITION.md`](https://github.com/choruzo/CLI/blob/main/STRATUM_PROJECT_DEFINITION.md)
- **Incidencias:** [github.com/choruzo/CLI/issues](https://github.com/choruzo/CLI/issues)

---

<div align="center"><sub>Apache License 2.0</sub></div>
