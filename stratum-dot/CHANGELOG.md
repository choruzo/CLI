# Changelog — Stratum Dot

Cambios de cada versión de Stratum Dot, el cockpit de escritorio de `stratumd`, de la más reciente a la más antigua. Los instaladores (`.exe`, `.deb`, `.AppImage`) están en las releases `dot-v*` de GitHub; mientras Dot sea 0.x, todas son **pre-releases**. La CLI se versiona aparte: ver [`stratum-cli/CHANGELOG.md`](../stratum-cli/CHANGELOG.md).

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y las versiones, [SemVer](https://semver.org/lang/es/).

## [0.6.0] — 2026-12-26

Versión preliminar. Las funciones de documentos requieren **Stratum CLI 0.20.0** y la caja v22.

### Añadido
- Arrastra hasta diez documentos a la ventana. Revisa la lista y pulsa *Share with box* para añadir las copias al borrador. Puedes preguntar por diferencias entre facturas o pedir un informe.
- El chat muestra los archivos generados y permite descargar la copia aprobada. Cada entrega se confirma por separado y llega también a los chats privados de Telegram vinculados cuando el canal está activo.
- En *Today* puedes usar el horario `watch` para ejecutar una rutina cuando se active un vigilante. Con Google Drive puedes actualizar un informe al cambiar una fuente.
- *Memory* indica cuándo sigue en curso el resumen de la conversación anterior.

## [0.5.0] — 2026-12-25

Pre-release, sigue siendo experimental. Va con **Stratum CLI 0.18.0** (revisión 4 del protocolo); con la 0.17.0 funciona y avisa de que el daemon es más viejo. Desde la 0.4.0, llega por el auto-update.

### Añadido
- **Cinco secciones siempre a la vista** —*Chat*, *Today*, *Memory*, *Sessions* y *System*—: abajo en la ventana compacta y a la izquierda en una ancha. *Today* junta recordatorios, rutinas y vigilantes en una agenda.
- **Aprobar, contestar y decidir planes desde el chat**, con la misma tarjeta y la misma confirmación nativa que el centro de aprobaciones, y con *Unlock approvals* a mano si están bloqueadas.
- **Reposo**: si la conversación lleva un rato callada, Dot dice si algo te espera, qué viene después y lo último que se dijo.
- **Pantalla de escucha** mientras se graba una nota de voz: las capas del logo se separan con tu voz y se juntan en silencio.

### Cambiado
- Aspecto nuevo, en oscuro y en claro: los colores del icono e IBM Plex. *Running* y *Waiting* ya no se confunden.
- Tres o más pasos seguidos y bien acabados se pliegan en una línea; los que fallan se ven siempre.
- Las versiones, *Check for updates* y *Quit Dot* pasan del pie a *System*.

### Corregido
- En la ventana por defecto, las pestañas *Telegram*, *Connectors* y *Health* quedaban fuera de la vista y no se podían pulsar.

## [0.4.1] — 2026-11-28

Pre-release, sigue siendo experimental. Necesita **Stratum CLI 0.17.0** o posterior (revisión 3 del protocolo). Con la 0.4.0 instalada, llega por el auto-update.

### Añadido
- **Notas de voz**, transcritas en local por el daemon (el audio no sale del equipo ni se guarda). Hay que activarlas en la CLI (`voice.enabled`) y descargar el modelo una vez con `stratum voice download`: Dot no lo descarga.
  - **Mantener `Ctrl+Alt+D`** más de 300 ms abre el Dot compacto en «Listening…», con el nivel del micro, y graba hasta soltar. Un toque lo abre como siempre. `Esc` mientras graba tira la nota.
  - **Botón de micro** junto a *Send* en el chat: se mantiene pulsado para grabar y se suelta para transcribir. Soltar fuera del botón o cambiar de ventana tira la nota.
  - El texto va **al campo para revisarlo**, nunca se envía solo. Si se envía tal cual lleva delante `[nota de voz, M:SS]`; si se corrige, va sin marca.
  - Graba el lado nativo con el micro por defecto del sistema, una nota a la vez y como mucho 5 minutos. La bandeja dice «listening…» mientras graba.
- El panel *Health* enseña el área **Voice** del diagnóstico.

### Cambiado
- El atajo del Dot compacto pasa de `Ctrl+Alt+Space` a **`Ctrl+Alt+D`**: el anterior lo usa también la app de Claude de escritorio.
- El Dot compacto, rediseñado: el campo en el centro con el micro dentro y una sola línea de atajos abajo.

## [0.4.0] — 2026-11-21

Pre-release, sigue siendo experimental. Necesita **Stratum CLI 0.16.0** o posterior (`npm install -g stratum-cli`). Es la primera con **auto-update**; quien tenga la 0.3.0 instala esta a mano una vez.

### Añadido
- **Auto-update**: Dot busca versiones nuevas al arrancar y cada 12 horas, sin molestar si no hay red, y avisa con un banner. Nunca instala solo: *Install and restart* o *Later*, que aparca esa versión. A mano, desde el pie (*Check for updates*). Cada paquete va firmado y Dot no instala uno con una firma que no sea la suya. El daemon y sus sesiones siguen mientras Dot se reinicia.
- **Sin la CLI**, Dot lo dice y explica cómo instalarla (`npm install -g stratum-cli`, Node.js 22 o posterior), con *Retry*. Dot no la lleva dentro: es la que trae el daemon.
- **Panel *Connectors***: los conectores del asistente (tiempo, transporte, Home Assistant, Google, Grocy…), con su estado y sus tools. Activar uno se confirma en la ventana nativa con lo que dice el daemon. Desactivar, no.
- **Panel *Reminders***: los recordatorios del asistente, pendientes y de los últimos 7 días, con *Cancel*. Al vencer, una notificación del sistema que abre el panel.
- **Panel *Watches***: los vigilantes del asistente (comprobaciones de conectores sin modelo que avisan al cumplirse una condición o lanzan una rutina), con pausar, reanudar y quitar. Sus avisos llegan como notificación del sistema.
- **Panel *Health***: el diagnóstico del daemon (`stratum doctor`): caja e imagen, caja de conectores, conectores y secretos, acceso a las cuentas, Telegram y modelo con visión, cada fila con cómo arreglarla. Los **avisos de degradación** (una credencial caducada, un conector que no responde, una imagen desfasada) llegan una vez por causa como notificación del sistema que abre *Health*.
- **Desfase de versiones**: si el daemon es más viejo que Dot, o al revés, un aviso que no bloquea dice qué hacer (reiniciar el daemon, actualizar la CLI o actualizar Dot). También sale en *Health*.
- **Inspector de memoria por secciones** (perfil, personas, proyectos, temas, áreas), con reclasificar, los **cambios sugeridos** del *dreaming* (aplicar o rechazar) y los **cambios recientes** del asistente en su memoria, con *Undo*.
- Tablas markdown en la conversación.

### Cambiado
- Las horas de los avisos van en formato de 24 horas.

## [0.3.0] — 2026-11-05

Pre-release, sigue siendo experimental. Necesita **Stratum CLI 0.13.0** o posterior. Instaladores sin firmar y sin auto-update.

### Añadido
- **Dot compacto**: `Ctrl+Alt+Space` o la bandeja abren una ventana flotante, sin marco y siempre encima, para escribirle al asistente (un turno, o steering si está trabajando). Se cierra con `Esc`, con el atajo o al perder el foco.
- **Conversación nueva** del asistente (*New conversation*, confirmada): la actual se compacta entera a su memoria de sesión, se archiva y la nueva la hereda en solo lectura. Si algo falla, la actual se queda como estaba.
- **Panel *Memory***: lo que recuerda el asistente, con procedencia (*Open* lleva a la conversación donde se guardó), búsqueda y *Forget* con confirmación; aparte, lo heredado de la conversación anterior.
- **Concesiones de aprobación** de 10, 30 o 60 minutos para una tool y un target («Allow for…»), con la duración en la confirmación nativa y un panel para revocarlas. Nunca en lo forzado, con frase ni en una rutina.
- **Conectores MCP del asistente**, solo de `companion.mcp.servers` en la config global de la CLI.
- **Panel *Telegram***: el bot y su estado, emparejar un chat (código y enlace, confirmado en la ventana nativa) y desemparejar. Los mensajes y resoluciones que llegan desde Telegram se marcan «From Telegram».
- **Imágenes del asistente** en la conversación (`send_image`), traídas del daemon por trozos.

### Cambiado
- Dot abre en la vista *Asistente*; la cabina de sesiones pasa a *Sessions* (`Esc` vuelve al asistente). Por debajo de 720 px los paneles del asistente van en pestañas.

## [0.2.0] — 2026-11-03

Pre-release, sigue siendo experimental. Necesita **Stratum CLI 0.12.0** o posterior (`npm install -g stratum-cli`). Instaladores sin firmar y sin auto-update.

### Añadido
- **Vista *Asistente***: Dot tiene su propio asistente, el agente `companion`, con su memoria y una sola conversación de larga vida en el daemon que sigue ahí tras cerrar Dot o reiniciar el daemon.
- **Panel de la caja**: estado, runtime, imagen, red y carpeta compartida de la caja del asistente, con arrancar, parar y recrear. El asistente solo ejecuta dentro de ella.
- **La pantalla de la caja en vivo** (solo lectura), con el indicador «using the screen» y Stop mientras el asistente la maneja. Avisa si el modelo no está declarado con visión, y el selector de *New chat* marca los que la tienen.
- **Rutinas**: panel para crear, editar, ejecutar ya, activar, desactivar y borrar tareas programadas del asistente, con su sesión propia («Routine · nombre» en la lista) y la marca «Proposed by the assistant» en las que propuso él. Al terminar una rutina, una notificación del sistema que, al pulsarla, abre su sesión.

### Cambiado
- Las sesiones del daemon y su conversación vuelven tras un reinicio del daemon (con Stratum CLI 0.9.0 o posterior).

## [0.1.0] — 2026-10-16

Primera pre-release pública, experimental: puede hacer cosas raras. Necesita **Stratum CLI 0.9.0-beta.0** o posterior (`npm install -g stratum-cli@beta`). Instaladores sin firmar y sin auto-update.

### Añadido
- Lista de las sesiones vivas de `stratumd` —alojadas en el daemon o publicadas por `stratum chat`/`run` desde una terminal— con estado, perfil, modelo, anfitrión, duración y pendientes.
- Detalle de una sesión con dos pestañas: **Chat** (la conversación, sacada de los eventos del protocolo) y **Activity** (run, contexto, tokens, jobs, tools y actividad reciente).
- **New chat**: abre una sesión alojada en el daemon, que sobrevive a Dot.
- Pausar, reanudar, cancelar (con confirmación) y redirigir (steering) un run, sin actualización optimista: la interfaz cambia cuando lo confirma el daemon.
- **Approval Center**: aprobaciones, preguntas y planes de cualquier sesión. La autoridad de aprobar va por una conexión nativa aparte, desbloqueada con la clave de aprobador en una ventana propia; la clave nunca llega al webview y cada resolución sensible se confirma en una ventana nativa.
- Antes de enviar credenciales, Dot comprueba con el sistema quién atiende el canal del daemon.
- Una sesión traspasada de una terminal al daemon (`/detach`) sigue en su sitio, con su conversación, y pasa a aceptar mensajes.
- Bandeja (sesiones, lo que te espera, abrir el Approval Center, salir), instancia única y atajos de teclado.
- Arranca el daemon con `stratum daemon start` si no hay ninguno; nunca lo apaga.
