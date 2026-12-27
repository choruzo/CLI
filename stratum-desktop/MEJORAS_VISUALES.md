# Mejoras visuales de Stratum Desktop

Revisión del frontend (`src/styles.css`, `src/components/**`) con una restricción: **ninguna mejora puede costar rendimiento**. En la práctica eso significa:

- Animar solo `transform`, `opacity` y colores; nunca `width`/`height`/`top` en elementos que se repiten.
- Nada de `backdrop-filter` ni `filter: blur()` sobre zonas grandes o que hagan scroll (WebView2 repinta la capa entera en cada frame). Única excepción, pedida expresamente (2026-11): la ventana de Ajustes, un cristal flotante sobre el chat; el desenfoque va en la ventana (no en el velo ni en su zona de scroll) y solo existe mientras está abierta.
- Sombras grandes solo en elementos pequeños o flotantes (menú `/`, diálogos), nunca en cada mensaje.
- Ninguna animación en bucle nueva: las que ya existen (cursor, estratos, spinner) bastan.
- Todo respeta `prefers-reduced-motion`, que ya neutraliza animaciones y transiciones de forma global.

## Cambios aplicados

### 1. Composer rediseñado (`InputArea.tsx` + `styles.css`)

| Antes | Después |
|---|---|
| Textarea con borde propio y dos botones de texto al lado («Adjuntar», «Enviar») | Una sola tarjeta redondeada (14 px) que contiene todo: `+` a la izquierda, textarea sin borde en el centro y la flecha `>` a la derecha |
| «Detener» como botón de texto | Botón circular con un cuadrado ■ (el icono de parar habitual) |
| Enviar deshabilitado = ámbar al 45 % (parecía pulsable) | Gris neutro: se distingue a simple vista |
| Foco = outline del textarea | Anillo suave en la tarjeta (`:focus-within`, 3 px de ámbar al 16 %) |

- Los iconos son SVG en línea con la misma rejilla 24×24 y los trazos redondeados del sidebar, sin fuentes de iconos ni dependencias.
- **Accesibilidad intacta**: los botones conservan `aria-label` «Adjuntar ficheros», «Enviar» y «Detener», así que siguen funcionando los tests (`files.test.tsx`, `useAgentStream.test.tsx`) y los E2E (`clickButton('Detener')`, `clickButton('Adjuntar ficheros')`). Se añade `title` con el atajo («Enviar (Enter)», «Detener (Esc)»).
- Los chips de adjuntos y los avisos van dentro de la tarjeta, encima del texto.
- Pulsar un botón da una respuesta táctil de `scale(0.92)` (solo `transform`).

### 2. Pulido general (sección «Pulido visual» al final de `styles.css`)

- **Scrollbars finas en la paleta** (`scrollbar-width: thin` + `scrollbar-color`): sustituyen las grises del sistema, que desentonaban con el tema oscuro. Coste nulo.
- **Selección de texto** en ámbar translúcido en vez del azul del sistema (el editor JSON conserva su regla propia, más específica).
- **Cifras tabulares** (`font-variant-numeric: tabular-nums`) en StatusBar, duraciones de tools, latencia y contador de palabras del razonamiento: los números que cambian ya no hacen bailar el ancho.
- **Hover fundido** (140 ms, solo color/fondo/borde) en botones, chips, rail, iconos y conversaciones del sidebar; `translateY(1px)` al pulsar botones.
- **Burbuja del usuario** con un tinte cálido (`color-mix` al 7 % de ámbar) y la esquina inferior derecha apuntando al emisor; antes era idéntica a cualquier panel.
- **Markdown**: `h1`/`h2` con línea inferior, `hr` estilizado, algo de aire entre ítems de lista, cabeceras de tabla con fondo, y `line-height` de 1.5 en bloques de código.
- **Estado vacío** con el logo de estratos (`AppLogo`, el SVG que ya usa el onboarding) sobre «¿En qué puedo ayudarte?», y el texto de ayuda menciona ahora «el botón +».
- **Menú `/`**: radio de 10 px y entrada con el mismo `message-in` que los mensajes (una vez, 140 ms).
- **Tool calls**: la cabecera se ilumina al pasar el ratón.
- `-webkit-font-smoothing: antialiased` en toda la ventana.

**Verificación**: `npm run build` (typecheck + Vite) y los 162 tests de Vitest pasan; se revisó el composer en una captura con el CSS compilado (normal, deshabilitado y detener). El CSS pasa de ~39 a 42,9 kB (7,9 kB gzip).

### 3. Segunda tanda: sugerencias 1, 2, 4, 6 y 9

- **Copiar en bloques de código** (`MarkdownRenderer.tsx`, `CodeBlock`): `pre` → `div.code-block` con cabecera (lenguaje o «código») y botón «Copiar» visible con `:hover`/`:focus-within`; copia el `textContent` sin el salto final y confirma con «✓ Copiado» 1,5 s (`hooks/useCopy.ts`). Un fallo del portapapeles no marca nada.
- **«Ir al final»** (`ConversationView.tsx`): el scroll va dentro de `.conversation__viewport` y el botón flota sobre su borde inferior mientras el usuario no está abajo; punto ámbar si la altura creció desde que subió. Entra con un `translate` de 140 ms, una vez.
- **Iconos por tipo de tool** (`ToolCallBlock.tsx`, `toolIcon`): fichero, lápiz, lupa, carpeta, globo, memoria, lista, pregunta y terminal; `mcp__*` → enchufe y lo desconocido → llave. Iconos compartidos en `chat/icons.tsx`, misma rejilla que el sidebar.
- **Acciones por mensaje** (`AgentMessage.tsx`, `MessageActions`): copiar respuesta (texto visible, sin sintaxis ni cabeceras de código), copiar como markdown y reintentar (solo si no hay otro turno en marcha). Bajo la respuesta, alineadas a la izquierda, y solo por opacidad: ocupan su hueco siempre, así que nada salta al pasar el ratón.
- **Tipografía**: **IBM Plex Sans + IBM Plex Mono** (elegida frente a Inter/JetBrains Mono, Geist, Atkinson Hyperlegible y Source tras compararlas). Ocho woff2 del subconjunto latino en `src/assets/fonts/` (≈165 kB; licencia OFL en `OFL.txt`) con `@font-face` propio en `src/fonts.css` y `font-display: swap`; sin dependencia npm y sin tocar la CSP. Solo los pesos que usa el CSS (Sans 400/400i/500/600/700, Mono 400/400i/600): un peso nuevo exige añadir su fichero. Los controles de formulario y `pre`/`code`/`kbd` heredan ahora la familia explícitamente.

Tests en `chat/visual-polish.test.tsx` (9).

### 4. Retoque de 2026-10: ámbar solo para lo principal (sección «Retoque visual» al final de `styles.css`)

Tras una ronda de capturas de todas las pantallas, el naranja estaba en todos los botones y ya no distinguía nada. Criterio: **el ámbar marca solo la acción principal y lo activo**; el resto, neutros.

- **Botones**: `.button` pasa a neutro (borde `borderMedium`, texto `textResponse`); `.button--primary` (relleno ámbar) queda para la acción principal de cada sitio («Nueva», «Abrir la configuración», instalar actualización…). Nuevo `.button--small`.
- **Raíl**: el panel activo se marca una vez (fondo tintado + icono ámbar), sin la barra lateral además de la caja. Conversaciones e índice, igual: fondo, sin barra.
- **Paneles**: cabecera de alto fijo en los cuatro (el índice ya no queda desalineado); «Recargar» es un icono (`ICON.refresh`, `aria-label` «Recargar»).
- **Ficheros**: icono, nombre y tamaño en una fila; «Guardar» y «Abrir» son iconos (`download`, `external`) que aparecen con `:hover`/`:focus-within`, con sus `aria-label` de siempre.
- **Contexto**: total grande, barra apilada por capas (sistema, tools, memoria de sesión, reciente) en proporción a la entrada utilizable, y leyenda con sus colores; la conversación guardada, en dos tarjetas de cifra. Solo pinta las cifras del informe.
- **Avisos de la app**: tira fina con filo ámbar a la izquierda y el comando en una píldora. Arreglo: el texto va en un `span.notice__text`; antes cada nodo suelto era un hijo del flex y `space-between` abría huecos enormes alrededor del `<code>`.
- **Composer**: un único borde ámbar tenue con el foco, sin el anillo de 3 px.
- **Estado vacío**: cuatro chips de sugerencia (`SUGGESTIONS` en `ConversationView.tsx`) que **rellenan** el campo (`InputAreaHandle.fill`), no envían.
- **Ajustes**: columna centrada de tarjetas (Configuración, Ventana, Conversaciones, Actualizaciones, Diagnóstico), rutas en monoespaciada, atajo en `<kbd>`, título en neutro. Mismos datos y mismos botones; el scroll queda en el borde de la ventana (la columna se centra con `padding`).

**Verificación**: `tsc`, 108 tests de Vitest, `test:native` y la suite E2E (12) pasan; capturas antes/después con el arnés E2E.

### 5. Jerarquía visual de 2026-11 (sección «Jerarquía visual» al final de `styles.css`)

Misma paleta; cambia el orden en que se lee cada pantalla.

- **Ajustes, ventana flotante de cristal** (`SettingsPanel.tsx`): deja de tapar la ventana. `.settings-layer` (velo que atenúa el chat, pulsar fuera cierra) + `.settings` (el cristal: fondo translúcido, `backdrop-filter`, borde claro y sombra). A la izquierda, un **índice de secciones** que sigue al scroll (`aria-current`) y salta a cada una; `SettingsEditor` le dice qué secciones pinta (`onSections`). Todas siguen en una sola columna, así que nada se desmonta al navegar. El foco entra en el diálogo al abrirlo (Esc cierra sin pulsar dentro) y el pie lleva la versión.
- **Cada ajuste es una fila**: nombre, etiquetas y ayuda a la izquierda; el control en una columna fija a la derecha. Las secciones pierden la caja (título de 15 px y una línea entre ellas); la única caja que queda es la de cada provider. Sí/No es un interruptor, y «Guardar» solo se ve cuando hay algo que guardar (`visibility`, su hueco no se mueve).
- **Tablas del markdown**: marco redondeado, filas separadas por una línea, cabecera como rótulo pequeño.
- **Estado vacío**: las cuatro sugerencias en rejilla de 2 × 2 (antes 3 + 1).
- **Skills** del panel de contexto: nombre en monoespaciada y dos líneas de descripción (la entera, en `title`), en vez de una lista de viñetas con párrafos.
- **Barras de desplazamiento**: solo el pulgar redondeado (`::-webkit-scrollbar`), sin las flechas que dejaba `scrollbar-width: thin`.
- **Composer estrecho** (con la trayectoria abierta): el botón del modelo se recorta antes de comerse el campo (`@container`).

**Verificación**: `tsc`, los 206 tests de Vitest, capturas antes/después con el arnés E2E y un guion sobre la app real (foco al abrir, índice, Esc, clic fuera).

## Mejoras de interfaz

El 27 de diciembre se incorporaron los puntos 5, 7, 8 y 10–13. Los errores requieren cierre manual. El tema sigue al sistema por defecto y admite selección manual.

Por orden de relación impacto/esfuerzo. Todas son compatibles con la restricción de rendimiento.

### Alta prioridad

1. ✅ *(aplicada, ver §3)* **Botón «Copiar» en los bloques de código**, con la etiqueta del lenguaje en una cabecera fina (`pre` → `div.code-block` con `header`). Hoy no hay forma de copiar un bloque sin seleccionarlo a mano. Solo aparece con `:hover`/`:focus-within`, con `navigator.clipboard` y un «✓ Copiado» de 1,5 s.
2. ✅ *(aplicada, ver §3)* **Botón flotante «Ir al final»** cuando el usuario ha subido y llega texto nuevo (`ConversationView` ya sabe si está «pegado» abajo: `stickRef`). Pequeño círculo sobre el composer con una flecha ↓ y un punto ámbar si hay contenido sin leer.
3. ✅ *(aplicada, ver §4)* **Sugerencias en el estado vacío**: 3–4 chips («Resume un fichero», «Explica este error», «Redacta un correo») que rellenan el composer. Reutilizan `.chip`.
4. ✅ *(aplicada, ver §3)* **Iconos por tipo de tool** en `ToolCallBlock`: fichero (read/write/edit), lupa (glob/grep/web_search), globo (web_fetch), cerebro (memoria). Hoy todas llevan el mismo glifo; con un `Record<toolName, path>` como el del sidebar se lee de un vistazo qué está haciendo el agente.

### Media prioridad

5. ✅ **Marca del agente al inicio de cada turno**: el logo de estratos en miniatura (14 px) junto a la primera línea de la respuesta, en lugar de texto suelto. Ayuda a escanear conversaciones largas.
6. ✅ *(aplicada, ver §3)* **Acciones por mensaje al pasar el ratón** (copiar respuesta, reintentar, copiar como markdown), alineadas a la derecha y solo con `:hover`/`:focus-within`, como las de `.conv-item__actions`.
7. ✅ **Avisos como toasts** (esquina inferior derecha, se van solos a los 5 s) en vez de líneas `notice--dismissable` que empujan el composer hacia arriba.
8. ✅ **StatusBar por segmentos**: separadores `·` o pequeñas «píldoras» con fondo en provider, modelo, tokens y contexto; el porcentaje de contexto como una barra de 40 px (ya existe `.progress`).
9. ✅ *(aplicada, ver §3)* **Tipografía propia empaquetada**: Inter (UI) y JetBrains Mono (código) en `woff2` locales con `font-display: swap`, ~150 kB en total y sin red. Da identidad y un render idéntico en Windows, macOS y Linux (hoy depende de `system-ui`). Subconjunto latino para no pagar glifos que no se usan.
10. ✅ **Resaltado de sintaxis más rico**: la paleta de `hljs-*` solo cubre seis clases; añadir `hljs-variable`, `hljs-type`, `hljs-meta`, `hljs-tag`/`hljs-name` (HTML/JSX) y `hljs-regexp`. Solo CSS.

### Baja prioridad / más trabajo

11. ✅ **Tema claro**: la paleta ya es un objeto de tokens (`theme.ts` → `--color-*`), así que bastaría un segundo objeto y `prefers-color-scheme`. Requiere revisar el contraste AA con `theme.test.ts` y los colores fijos que quedan (`#c42b1c` del cierre, `rgba(245,158,11,…)` del editor JSON).
12. ✅ **Ajustes en tarjetas**: agrupar las secciones de `SettingsPanel` en tarjetas con título e icono, como hacen las apps de escritorio modernas.
13. ✅ **Transición entre conversaciones**: un `opacity` de 120 ms al cambiar de conversación en el sidebar, para que no «parpadee» el contenido.

### Mejoras de rendimiento que acompañan a lo visual

- Se descartó `content-visibility: auto` con altura estimada. En la prueba exploratoria con 1.000 mensajes cambió el recorrido de 126.890 a unos 117.500 px. La solución conserva la altura y todas las anclas.
- ✅ **Carga bajo demanda**. Markdown y el resaltado se cargan al mostrar una respuesta o una vista previa Markdown. Ajustes, Conectores y Trayectoria se cargan al abrirlos. Una sesión restaurada con respuestas puede necesitar Markdown desde el inicio.
- Mantener la regla actual: las animaciones nuevas, en `transform`/`opacity`, y cualquier bucle nuevo, detrás de `prefers-reduced-motion`.

### Validación del 27 de diciembre de 2026

En el build de producción de Vite, el JavaScript inicial pasó de 904 772 a 489 098 bytes (−45,9 %). Con gzip de Node pasó de 266 913 a 141 857 bytes. La suma de los seis módulos es de 907 475 bytes sin comprimir. Estas cifras miden JavaScript, sin CSS, fuentes ni ejecutable nativo. Las mediciones de arranque se detallan más abajo.

La prueba `e2e/appearance.e2e.mjs` usa Tauri con un daemon aislado y un modelo simulado. En Windows con WebView2, a 1100 × 720, se revisaron las capturas del chat, los ajustes generales y el editor de razonamiento en ambos temas. Para repetirla, compila con `npm run e2e:build` y ejecuta `node --test e2e/appearance.e2e.mjs` con los drivers de la suite. Define `STRATUM_E2E_ARTIFACTS` para guardar las seis capturas.

### Arranque e historial en Windows · 27 de diciembre de 2026

[Prueba reproducible](e2e/benchmark.mjs) y [muestras completas](e2e/benchmark-windows.json).
Windows 11 Home, Ryzen 5 5600G, WebView2 159, 1100 × 720, frontend de producción
`index-CLAKFyPV.js` y host Rust de depuración. Cada tanda usa un HOME temporal, un
daemon real ya iniciado y un modelo local simulado. No se vacían las cachés del sistema.

Desde la creación del proceso hasta detectar el campo de entrada habilitado, la
mediana fue 1.234 ms en vacío (10 aperturas, 899–1.978 ms) y 1.236 ms con
historial (6 aperturas, 867–1.440 ms). La barra de título apareció en el DOM
a los 1.222 y 1.204 ms de mediana, respectivamente. WebDriver puede detectar
los elementos con retraso. El primer pintado de contenido solo se registró en
9 de 16 aperturas y se conserva separado. La comprobación y el arranque del
daemon mediante la CLI tardaron entre 4,63 y 7,18 s en cuatro ejecuciones.
Ese intervalo incluye dos invocaciones de la CLI y no se suma al de Desktop.

La sesión sintética contiene 500 preguntas y 500 respuestas con Markdown y
un bloque de JavaScript cada cinco respuestas. Solo se carga el historial
visible de la conversación, sin reconstruir el contexto del modelo. Los últimos
200 mensajes con Markdown aparecieron en el DOM a los 1.561 ms de mediana.
Se cargaron 16 páginas anteriores de 50 mensajes por apertura. Desde el clic
hasta detectar el cambio y esperar dos cuadros más, la mediana fue 145 ms
en 96 páginas, 126,5 ms para la primera y 214,5 ms para la última.

| Mensajes montados | Elementos en el área de scroll | FPS a 40 px por cuadro | p95 de intervalo (ms) | FPS al recorrer todo |
|---:|---:|---:|---:|---:|
| 200 | 2.463 | 135 | 7,1 | 113 |
| 500 | 6.153 | 95 | 14,0 | 48 |
| 1.000 | 12.301 | 56 | 27,9 | 23 |

Medianas de tres pasadas de 120 intervalos de `requestAnimationFrame` por
tamaño y modo. El recorrido completo aumenta el salto entre cuadros. El fijo
recorre los últimos 4.800 px. Se mide la cadencia de callbacks, sin medir la
presentación física del monitor. Las tandas se ejecutaron por separado.
No hay medición anterior al cambio de bundle.

Para repetir en Windows, prepara los drivers de la suite E2E y la CLI compilada,
define `STRATUM_E2E_NATIVE_DRIVER` con la ruta de msedgedriver y ejecuta desde
`stratum-desktop` con nombres de salida nuevos.

```powershell
npm run build
cargo build --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol
$env:STRATUM_BENCH_SCROLL = 'full'
node e2e/benchmark.mjs full.json
$env:STRATUM_BENCH_SCROLL = 'fixed'
node e2e/benchmark.mjs fixed.json
```

### Repetición tras optimizar el historial · 27 de diciembre de 2026

[Muestras posteriores](e2e/benchmark-windows-optimized.json). Misma prueba,
equipo, tamaño, perfil de compilación y datos sintéticos, con `index-CT4lw3lg.js`.
Cada par muestra la mediana anterior y la nueva.

| Mensajes | FPS a 40 px por cuadro | FPS en recorrido completo | p95 fijo (ms) | p95 completo (ms) |
|---:|---:|---:|---:|---:|
| 200 | 135 → 132 | 113 → 130 | 7,1 → 7,1 | 14 → 7,1 |
| 500 | 95 → 144 | 48 → 143 | 14 → 7,1 | 29,4 → 7,1 |
| 1.000 | 56 → 143 | 23 → 128 | 27,9 → 7,1 | 56,2 → 13,9 |

Con 1.000 mensajes permanecen los 12.301 elementos y 126.890 px de recorrido.
Los intervalos por encima de 33,4 ms pasaron de 18 a 0 en modo fijo y de 321 a 0
en recorrido completo, sobre 360 intervalos por modo. La mediana de las 96
páginas de 50 mensajes bajó de 145 a 77,5 ms y la de la última de 214,5 a 82,5 ms.

El índice solo busca el turno cuando está abierto y usa búsqueda binaria.
La lista reutiliza los mensajes cerrados de texto sin volver a procesarlos al
paginar. La animación de entrada deja de mantener el efecto al terminar.
Sin este último cambio, la tanda intermedia dio 81 FPS fijos y 65 en recorrido
completo con 1.000 mensajes. Se conserva la lista completa para selección,
búsqueda y navegación. En la comprobación nativa el chat abrió al fondo,
la posición varió 0,66 px al paginar y el índice seleccionó el turno correcto
con un desfase de 0,41 px.

**Arranque.** La mediana en vacío subió de 1.234 a 1.612 ms. Hubo mucha
variación entre tandas (2.135–4.637 ms y 854–1.089 ms). Con historial, el
campo se habilitó en 932,5 ms frente a 1.236 ms y el Markdown inicial apareció
en 1.386 ms frente a 1.561 ms. La carga de otras aplicaciones no se controló.
Estas muestras no permiten atribuir al cambio las diferencias de arranque.

### Arranque en vacío con control de carga previa · 27 de diciembre de 2026

[Muestras de arranque](e2e/benchmark-empty-windows.json). Mismo binario
`index-CT4lw3lg.js`, WebView2 a 1100 × 720, plan Equilibrado, daemon activo y
perfil temporal sin sesiones. Se hicieron dos calentamientos y diez arranques
medidos, sin builds ni otras pruebas en paralelo. Se esperó a que la CPU
media del sistema durante los 1,5 s previos fuese como máximo del 25 %.
El rango observado antes de abrir fue 18,7–23,8 % y durante la apertura
36,2–58,3 %. No se interrumpieron otras aplicaciones.

El campo de entrada se habilitó en 945 ms de mediana (851–1.124 ms).
WebView2 informó del primer pintado en ocho de las diez aperturas, con
1.298 ms de mediana. Se trata de procesos nuevos con cachés calientes.
No se reprodujo la mediana anterior de 1.612 ms. No se repitió el binario
anterior a la optimización con este control de carga.

Para repetir con los mismos requisitos del benchmark anterior en Windows:

```powershell
$env:STRATUM_BENCH_EMPTY = '1'
try { node e2e/benchmark.mjs empty.json }
finally { Remove-Item Env:STRATUM_BENCH_EMPTY }
```
