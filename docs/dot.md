# Stratum Dot

En **0.5.0** la navegación se reparte entre *Chat*, *Today*, *Memory*, *Sessions* y
*System*. Desde el chat puedes grabar una nota de voz, resolver solicitudes y abrir
otra conversación. *Today* reúne recordatorios, rutinas y vigilantes. *System* agrupa
el diagnóstico, los conectores, Telegram y las actualizaciones. Las secciones por
hito describen cómo evolucionó la aplicación. Consulta también el
[historial de versiones](../stratum-dot/CHANGELOG.md) y el [roadmap](../CLI-DOC/Roadmap.md).

## Documentos en el asistente (M26, en desarrollo)

| Fase | Qué permite hacer | Estado |
|---|---|---|
| M26.1 | Compartir un documento desde Dot o Telegram y leer su texto dentro de la caja | Implementada, sin publicar |
| M26.2 | Crear, editar y exportar documentos y recibir los archivos resultantes en Dot o Telegram | Implementada, sin publicar |
| M26.3 | Leer escaneos mediante OCR e interpretar imágenes, gráficos y tablas complejas | Implementada, sin publicar |
| M26.4 | Adjuntar varios archivos, compararlos, citar fuentes y gestionar versiones y copias | Implementada, sin publicar |
| M26.5 | Importar desde Google Drive y actualizar informes al cambiar una fuente | Implementada, sin publicar |

### M26.1 · Compartir y leer un documento

Se requiere el código posterior a CLI 0.19.0 y Dot 0.5.0 y la imagen de la caja
v18. Las versiones publicadas el 25 de diciembre aún no incluyen esta función.
Con la imagen v18 la respuesta al documento llega como texto. La generación y
entrega de archivos de M26.2 requiere la imagen v19 y los clientes actualizados.

- **Dot**. Arrastra un archivo a la ventana principal. Revisa el nombre y pulsa
  *Share with box* para copiarlo a la carpeta compartida. Dot añade la referencia
  al borrador del asistente. Escribe tu pregunta y envíala. *Cancel* antes de copiar
  descarta la oferta. Si sueltas otro documento, sustituye al pendiente.
- **Telegram**. En el chat privado emparejado, envía el documento como archivo
  y escribe la pregunta en el pie. El envío comparte el archivo y entrega la
  referencia al asistente directamente. Una foto sigue el flujo de imágenes.
- **Formatos**. PDF, DOCX, XLSX, PPTX, ODT, ODS y ODP, hasta 10 MiB por archivo.
  M26.1 extrae texto sin descifrar archivos ni recalcular fórmulas. Para los
  escaneos y las imágenes, consulta M26.3.
  Las tablas, estilos y diseños complejos pueden perder información.
- **Privacidad**. La copia permanece en `~/.stratum/companion/exchange` con un
  nombre generado, incluso si se borra el borrador. Elimina las copias que ya no
  necesites desde esa carpeta. El texto que consulta el agente puede llegar al
  proveedor configurado y quedar en el historial o en la traza de herramientas.

El lado nativo recibe la ruta al soltar el archivo. El comando `dot_document_share`
solo admite el identificador de un uso de la última oferta y la decisión. El
webview no elige rutas de origen ni destino. El daemon de Telegram comprueba
el emparejamiento antes y después de descargar. Los dos caminos comprueban
extensión, tamaño y cabecera básica. El lector dentro de la caja comprueba el
contenido al abrirlo. Una cabecera válida no garantiza que el documento sea legible.

Dentro de la caja, `stratum-read /exchange/document-….pdf` devuelve hasta 16 000
caracteres por petición e indica el desplazamiento para continuar. Los documentos
son datos no confiables. El lector no ejecuta macros, no extrae el ZIP al disco y
rechaza XML con DTD. El asistente sigue usando `exec` con destino a su caja.

### M26.2 · Crear, editar y recibir archivos

Pide el resultado en el mismo mensaje que el adjunto. Por ejemplo,

> Lee esta factura. Crea una hoja de gastos XLSX con el concepto y el importe,
> exporta el resumen a PDF y compárteme los dos archivos.

El asistente trabaja dentro de la caja. Puede dejar un archivo en `/exchange`
sin enviarlo. Para entregarlo usa `send_document`, que pide **una confirmación
por archivo en Dot**. Antes de aprobar, revisa la ruta y los destinatarios.
La aprobación permite descargar la copia en Dot y envía el archivo completo,
sin redactar, a **todos los chats privados vinculados** si el canal está activo.
Una solicitud forzada se puede denegar desde Telegram. Para aprobarla se
necesita Dot. Si solo quieres conservar el resultado en la caja, rechaza el envío.

- **Dot**. Pulsa *Download XLSX*, *Download PDF* o el botón del formato
  correspondiente. La aplicación guarda `Stratum-<id corto>.<ext>` en Descargas
  sin abrirlo ni sobrescribir una copia existente. En Windows, si usas un perfil
  temporal, crea su carpeta de Descargas antes de iniciar Dot. Si ya estaba
  abierto cuando la creaste, sal de la aplicación y vuelve a abrirla.
- **Telegram**. El adjunto aparece como documento. El botón de Dot confirma
  que la copia local está disponible. La entrega a Telegram depende del estado
  del canal y de la vinculación cuando se procesa el envío.
- **Conservación**. El original y el resultado permanecen en la carpeta compartida.
  Cada aprobación crea además una copia en `~/.stratum/companion/documents`, fuera
  del alcance de la caja. Si la eliminas, esa descarga dejará de funcionar.
  Las copias ya descargadas o enviadas siguen en su destino.

#### Formatos y límites de edición

`stratum-write` recibe un objeto JSON por la entrada estándar de `exec` y una
ruta nueva de salida. El nombre admite letras ASCII, números, guiones y guiones
bajos. La entrada JSON admite hasta 1 MiB y el archivo hasta 10 MiB. Consulta
`stratum-write --help` dentro de la caja.

| Operación | Ejemplo de entrada |
|---|---|
| Crear XLSX con importes numéricos | `{"rows":[["Concepto","EUR"],["Taxi",25.75]]}` |
| Corregir una celda en otra copia XLSX | `{"source":"/exchange/gastos.xlsx","cells":{"B2":18.50}}` |
| Crear DOCX o PDF | `{"title":"Resumen","paragraphs":["Gastos de viaje"],"rows":[["Taxi",25.75]]}` |
| Editar texto de un DOCX | `{"source":"/exchange/informe.docx","replace":{"Taxi":"Tren"}}` |
| Exportar XLSX a PDF | `{"source":"/exchange/gastos.xlsx","title":"Gastos de viaje"}` |

La edición reconstruye el contenido con estilos nuevos. Úsala con hojas sencillas
de una pestaña o documentos con párrafos y una tabla como máximo. Se rechazan
fórmulas, celdas combinadas y relaciones externas. Las imágenes, cabeceras,
gráficos y maquetación original pueden perderse. En PDF caben hasta diez
columnas. Comprueba el resultado antes de compartirlo. El lector de M26.1
mantiene sus siete formatos. El generador produce XLSX, DOCX y PDF.

### M26.3 · Escaneos, imágenes y tablas

Con la caja v20, arrastra un PDF, PNG o JPEG a Dot o envíalo **como archivo
con nombre** por Telegram. El límite es de 10 MiB. Si lo envías como foto,
Telegram puede comprimirlo y el asistente lo recibe por la vía habitual de
imágenes en memoria. Para probar una tabla con columnas agrupadas puedes pedirle

> En la página 2, busca la fila Taxi y la columna Abril del segundo trimestre.
> Comprueba el importe, identifica los colores de las barras de izquierda a
> derecha e indica qué datos no se distinguen bien.

`inspect_document` procesa una página por llamada, empezando en 1. Para un
PDF con portada de texto y páginas escaneadas, indica cuáles te interesan.
La caja renderiza la página con Poppler y ejecuta Tesseract en español e inglés.
También puedes leer solo el OCR con `stratum-read /exchange/scan.pdf --page 2`.
El resultado incluye el número de página y el total, marca como `[?palabra]`
las palabras con confianza inferior a 75 y aproxima la separación entre columnas.
Se muestran hasta 16 000 caracteres. La ausencia de marcas no garantiza exactitud.

Con visión declarada en `models.<id>.vision`, el proveedor configurado recibe
también la imagen de la página, de hasta 1600 píxeles por lado, por el mismo
canal temporal de las capturas. El OCR sí puede quedar en el historial. Sin
visión, el modelo recibe solo el texto y debe indicar que no ha comprobado el
diseño, los colores ni las relaciones gráficas. Para examinar el diseño de un
archivo de Office, expórtalo primero a PDF. No se admiten imágenes animadas
ni imágenes de más de 20 megapíxeles o de más de 16 000 píxeles por lado.

### M26.4 · Comparar documentos y gestionar copias

Usa la caja v21 o posterior y las versiones de desarrollo de la CLI y Dot. Cada lote admite
hasta diez archivos de 10 MiB cada uno. El asistente recibe referencias a copias
con nombres aleatorios. Los nombres originales se quedan fuera del mensaje.

- **Dot** permite arrastrar varios archivos juntos. Revisa la lista en el orden
  que muestra la ventana. *Share with box* copia el lote y añade las referencias
  al borrador. Puedes editar la pregunta antes de enviar. *Cancel* descarta la oferta.
- **Telegram** admite documentos enviados como álbum en el chat privado vinculado.
  Envíalos como archivos y escribe la pregunta en el pie. El bot ordena los
  mensajes por su identificador y agrupa los del mismo álbum hasta que pasan
  1,2 segundos sin novedades. Si la pregunta llega antes, cierra el lote y se
  incorpora al turno. Una entrega tardía puede abrir otro turno.
- Si falla una copia, se intenta retirar lo copiado en ese lote. El asistente
  no recibe una comparación parcial.

> Compara las facturas #1 y #2. Dime qué concepto cambia, el importe anterior
> y el nuevo. Cita el archivo y la página o la hoja y la celda para cada dato.

En la caja, `stratum-read /exchange/antes.pdf --compare /exchange/despues.pdf`
compara el texto extraído. Las líneas con `-` corresponden al primer archivo y
las de `+` al segundo. Se admite un desplazamiento de caracteres después de la
segunda ruta. En XLSX se indica la hoja interna y la celda. En documentos de
texto sin paginación se usa el párrafo. La comparación no detecta por sí sola
cambios de diseño, gráficos ni fórmulas que den el mismo resultado. Si hay
escaneos, comprueba cada página de interés con `inspect_document`.

#### Versiones y eliminación

Pide «Guarda la primera factura como versión de gastos_abril» y repite con la
segunda usando la misma serie. El nombre admite de 1 a 40 letras ASCII, dígitos
y guiones bajos. Las versiones se guardan bajo petición, sin sobrescribir las
anteriores. Para comparar dos versiones guardadas pide recuperarlas primero.

| Petición | Resultado |
|---|---|
| «Lista las versiones de gastos_abril» | `list_documents` muestra hasta 30 identificadores por página, fecha y tamaño, de más reciente a más antiguo. |
| «Recupera la versión más antigua» | Se crea otra copia con nombre nuevo en `/exchange`. |
| «Borra la copia que acabas de recuperar» | Se elimina solo la copia identificada. La versión privada sigue guardada. |

`list_documents` distingue el intercambio (`exchange`), las revisiones en
`~/.stratum/companion/document-versions` (`versions`) y las copias aprobadas de
M26.2 (`deliveries`). `manage_document` pide confirmación individual en Dot al
guardar, recuperar o borrar. Solo permite borrar una versión, una entrega o
una copia de intercambio con el identificador de importación. Borrar una
entrega impide volver a descargarla en Dot. No retira el mensaje de Telegram,
los archivos ya descargados, el historial ni el original del usuario.

### M26.5 · Google Drive e informes por cambios

Con la imagen v22 puedes importar copias de archivos concretos y hacer que una
rutina actualice un informe cuando cambie la fuente. La sincronización va de
Drive al asistente. Los originales permanecen en Drive. SharePoint sigue como
posible integración futura.

#### Autorizar fuentes

1. Habilita la API de Drive en tu proyecto de Google Cloud y descarga un
   cliente OAuth de escritorio. Usa una cuenta dedicada con acceso solo a
   los documentos necesarios. El [permiso de Google `drive.readonly`](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
   permite leer todos los archivos accesibles para esa cuenta. El límite por
   alias lo aplica Stratum. Esta autorización es independiente de `google`
   y no cambia los permisos de Gmail, Calendar o Tasks.
2. En la terminal ejecuta `stratum connectors setup drive --client-file cliente.json`.
   Introduce en privado una lista como `ventas=ID_DEL_ARCHIVO,gastos=OTRO_ID`.
   En un enlace de Docs el identificador está entre `/d/` y la siguiente barra.
   Admite hasta 30 alias únicos de 1 a 40 caracteres, con letras minúsculas
   ASCII, dígitos y guion bajo, empezando por letra. Al repetir la configuración
   se sustituye la lista completa. No pegues el JSON ni los enlaces en el chat.
3. Completa la autorización en el navegador y activa Drive desde Dot o con
   `stratum connectors enable drive`. El daemon y la caja de conectores deben
   estar en marcha y esta última necesita acceso a Google.

Pide «Importa ventas de Drive y dime el total con la celda o página de origen».
`drive_fuentes` muestra los alias y `drive_revision` consulta una referencia
opaca de la versión. `drive_importar` lee la fuente antes y después de la
descarga para comprobar que la revisión coincide. El daemon valida el formato
y guarda una copia nueva de hasta 10 MiB con nombre aleatorio en `/exchange`.
El agente recibe la ruta, el alias y la revisión. Los bytes no viajan al modelo
en la respuesta de la herramienta.

Se admiten PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP, PNG y JPEG. Para los
[documentos nativos de Google](https://developers.google.com/workspace/drive/api/guides/ref-export-formats)
se exportan Docs y Presentaciones a PDF y Hojas de cálculo a XLSX. Una revisión
puede cambiar por metadatos. El vigilante no compara celdas ni páginas.

#### Actualizar un informe

En Dot o Telegram puedes pedir «Cuando cambie ventas en Drive, recalcula el
total del trimestre en un informe PDF nuevo. Usa solo la revisión del aviso.
Si no puedes leerla, avísame y detente». Aprueba en Dot la rutina y el
vigilante. También puedes crearlos desde la CLI, sustituyendo `ID_RUTINA`
por el identificador que devolvió el primer comando.

```powershell
stratum routines add --name "Ventas" --schedule watch --prompt "Importa ventas con drive_importar y la revisión del aviso. Si falla, detente. Lee la copia, cita las fuentes y crea un PDF nuevo en /exchange con el total trimestral."
stratum watches add --name "Cambios en ventas" --connector drive --check drive_revision --arg fuente=ventas --changes --every 5m --cooldown 5 --routine ID_RUTINA
```

El horario `watch` permite lanzar la rutina a mano o desde un vigilante.
No tiene temporizador propio. La primera consulta establece la referencia,
las siguientes comprueban cambios cada cinco minutos como mínimo. Se aplican
el descanso entre avisos y la regla de omitir ejecuciones si la rutina sigue
ocupada. El daemon debe estar activo. La generación del informe usa el modelo
configurado. Guardar una versión privada o entregar el archivo en Dot y
Telegram siguen requiriendo aprobación.

Para detener la sincronización desactiva Drive en Dot o ejecuta
`stratum connectors disable drive`. Para borrar las credenciales locales usa
`stratum connectors setup drive --clear`. Puedes revocar también la autorización
en Google. Una comprobación sin permiso no cuenta como revisión nueva. Una
rutina ya iniciada puede continuar trabajando con los datos que haya leído.
Las copias anteriores, el historial y los mensajes enviados se conservan.

### Pruebas de documentos

Para probar lectura, edición y exportación sin montar archivos personales, ejecuta estos comandos
en PowerShell desde `stratum-cli`.

```powershell
npm run build
docker build -t stratum-m26-verify:22 -f box-image/Containerfile box-image
Get-Content -Raw -Encoding utf8 scripts/test-documents.py | docker run --rm -i --network none --entrypoint python3 stratum-m26-verify:22 -
```

Para probar M26.5 ejecuta `node --import tsx scripts/m26-drive.e2e.mjs`.
Usa las cajas reales con la API de Drive simulada. El modelo también se
simula salvo que se indique un proveedor en `STRATUM_E2E_DRIVE_PROVIDER`.
La prueba no necesita credenciales de Google ni usa el bot de Telegram.

**Verificación de M26.5 del 26 de diciembre de 2026.** El conector empaquetado
se ejecutó en la caja de conectores y el asistente en su propia caja. Se
simularon las respuestas HTTP de Google y el paso del tiempo. Dos consultas
de la misma revisión no lanzaron la rutina. Un cambio generó un informe PDF
y se comprobó su contenido con `stratum-read`. Con el modelo simulado el
importe fue 321,75 y con `deepseek-v4-flash` fue 547,75. La copia de origen
coincidió byte a byte con la factura sintética en ambos casos. Al desactivar
Drive, el siguiente ciclo suspendió el vigilante y no generó otro informe.
Las pruebas automatizadas cubren además la revocación durante la descarga y
el cambio de revisión entre lecturas. Falta validar OAuth y la revocación con
una cuenta de Google real.

**Prueba de M26.5 en Dot y Telegram del 26 de diciembre de 2026.**
Se usaron la aplicación nativa de Windows, el bot emparejado, el daemon,
las dos cajas v22 y `deepseek-v4-flash`. Se simularon las respuestas HTTP de
Google con dos facturas sintéticas y se adelantó el reloj del vigilante entre
comprobaciones. La rutina y el vigilante estaban preparados en un perfil temporal.

La pregunta enviada desde Telegram llegó a Dot. La primera revisión de
`ventas` daba 216,75 EUR en la página 1 de la factura 805. Al cambiar la
fuente, Telegram aceptó el aviso y el resumen de la rutina. Se comprobó que
el PDF generado contenía 269,75 EUR, el número de factura y la revisión nueva.
Desde Dot se pidió contrastar el informe con la primera consulta de Telegram.
El asistente verificó la revisión vigente y calculó el aumento de 53 EUR.

Repetir la misma revisión no duplicó el informe. Tras desactivar Google Drive
en Dot y cambiar otra vez la revisión, el vigilante apareció suspendido en
Dot y Telegram aceptó el aviso. Solo hubo una ejecución de la rutina.
El PDF se comprobó dentro de la caja. La prueba no incluía enviarlo como
adjunto ni revocar una autorización real en Google.

Para probar la comparación, ejecuta `node --import tsx scripts/m26-compare.e2e.mjs`.
La prueba simula dos mensajes de un álbum en orden inverso y usa dos facturas
PDF sintéticas de dos páginas. Con `STRATUM_E2E_COMPARE_PROVIDER` se usa el
proveedor global indicado. Sin esa variable se simula el modelo.

**Verificación de M26.4 del 26 de diciembre de 2026.** La caja v21 pasó las
diez pruebas de documentos, incluidas las diferencias por página en PDF y por
celda en Excel. Con `deepseek-v4-flash` se identificó el cambio en el gasto de
taxi de 376,75 a 383,75 EUR y la página 2 de cada factura. Se probaron por
separado las confirmaciones simuladas y el arrastre de un PDF y un DOCX juntos
en la aplicación nativa de Windows. Se verificaron los nombres en la oferta, el
orden del borrador, los bytes copiados y la ausencia de envío automático.

**Prueba real de M26.4 en Dot y Telegram del 26 de diciembre de 2026.**
El usuario reenvió dos facturas PDF sintéticas como un álbum sin pie y envió
la pregunta por separado. Telegram entregó ambos documentos con el mismo
identificador de grupo. Dot los mostró juntos y en orden. Las descargas
coincidieron byte a byte con los originales.

La pregunta llegó cuando el agente ya había solicitado dos lecturas. El
agente descartó esas llamadas pendientes, retomó la lectura y usó
`stratum-read --compare` e `inspect_document`. En la página 2 de ambas
facturas, `deepseek-v4-flash` identificó el único cambio, un aumento de
59 EUR en Taxi, de 406,75 a 465,75 EUR. Los totales calculados fueron
579,25 y 638,25 EUR. Se comprobó la respuesta en la ventana nativa de Dot
en Windows y la aceptación del mensaje por Telegram.

Desde Dot se consultó también `list_documents` en la misma conversación.
Había dos PDF en intercambio, ninguna versión guardada y ninguna entrega.
Telegram aceptó también esta respuesta. La prueba fue de solo lectura y
no requirió aprobaciones. Guardar, recuperar y borrar con confirmación
real en Dot quedan pendientes de prueba.

Para probar OCR y visión, ejecuta `node --import tsx scripts/m26-vision.e2e.mjs`.
Crea un PDF sintético, comprueba el importe extraído y verifica que el modelo
simulado recibe la página en PNG. Si defines `STRATUM_E2E_VISION_PROVIDER`
con el nombre de un proveedor global con visión, la prueba envía la página
sintética a ese proveedor y comprueba el importe y el orden de los colores
en su respuesta. No contacta con Telegram.

**Verificación de M26.3 del 26 de diciembre de 2026.** La imagen v20 pasó
las nueve pruebas sin red. Cubren, entre otros casos, un PDF mixto, filas con
columnas muy separadas, PNG, JPEG, una imagen en blanco y páginas fuera de
rango. En la prueba integral con `deepseek-v4-flash` y una tabla sintética,
el modelo localizó 885,75 en la fila Taxi y la columna de abril de la segunda
página. Identificó las barras azul, roja, verde y naranja en el orden correcto.
El orden se sorteó para cada ejecución y no se incluyó en el texto del OCR.

**Prueba real de M26.3 en Dot y Telegram del 26 de diciembre de 2026.**
El bot envió otro PDF sintético con portada de texto y una tabla y un gráfico
escaneados en la segunda página. La pregunta se hizo primero en la ventana de
Dot sobre una copia descargada de Telegram. Después el usuario reenvió el PDF
al bot sin pie y escribió la pregunta en un segundo mensaje. Ambas descargas
coincidieron byte a byte con el original.

En el segundo recorrido, `stratum-read` señaló que la página 2 carecía de capa
de texto. Al llegar la pregunta, el agente descartó la llamada pendiente y
volvió a solicitar `inspect_document` sobre el archivo reenviado. En ambos
recorridos `deepseek-v4-flash` identificó la página 2, el importe 927,75 de
Taxi en abril y las barras roja, verde, naranja y azul de izquierda a derecha.
Se comprobó la respuesta en Dot y la aceptación del mensaje por Telegram.
La lectura no pidió aprobaciones. Esta prueba cubrió PDF. PNG y JPEG se
probaron por separado en la batería automatizada.

Para verificar la entrega, ejecuta `node --import tsx scripts/m26-output.e2e.mjs`.
Usa una caja temporal sin red, una factura con un importe aleatorio, el publicador
del protocolo de Dot y la cola de Telegram. Simula el modelo, las aprobaciones y
la API de Telegram. Compara los bytes enviados y las copias de descarga con
los archivos de la caja y vuelve a leer los importes.

**Verificación de M26.2 del 26 de diciembre de 2026.** El caso de la factura
pasó con la caja v19 y el proveedor simulado. En una segunda ejecución se usó
`deepseek-v4-flash` con una factura sintética. El modelo leyó el DOCX, generó
el XLSX, lo exportó a PDF y pidió compartir ambos archivos. Al volver a leerlos
se comprobó que la celda B2 y el informe conservaban el importe de 914,75 EUR.
Los bytes de cada copia privada y del envío simulado coincidieron con los
del archivo generado. Se probaron por separado la interfaz de Dot y el guardado
nativo.

**Prueba real del 26 de diciembre de 2026 en Windows.** El usuario reenvió la
factura DOCX de prueba sin pie de foto y mandó las instrucciones en el mensaje
siguiente. El bot recibió ambos por `getUpdates`. El DOCX descargado coincidió
byte a byte con el original. En la caja v19, `deepseek-v4-flash` corrigió un
primer intento de crear el XLSX con un campo `title` no admitido. El Excel
final contenía el gasto de taxi y el total de 914,75 EUR como números. El PDF
mostraba el mismo concepto e importe.

El usuario aprobó los dos envíos por separado en Dot. Se descargaron de nuevo
ambos adjuntos desde Telegram y se guardaron desde los botones de Dot.
Cada archivo coincidió byte a byte con la copia aprobada y el resultado de
la caja. La primera instancia de Dot no pudo localizar Descargas en el perfil
temporal (`UnknownPath`). La descarga funcionó al abrir otra instancia con la
carpeta ya creada, sin repetir las aprobaciones ni los envíos.

Para probar M26.1 y el arrastre múltiple de M26.4 en Windows, usa la imagen v22, Docker local y
una sesión de escritorio desbloqueada. Cierra Dot antes de empezar. El script
abre el ejecutable de prueba y usa el ratón para arrastrar dos veces un PDF
y después un PDF y un DOCX juntos.
Deja libre el ratón hasta que termine. Desde `stratum-cli`, con las dependencias
de ambos proyectos instaladas, ejecuta

```powershell
npm --prefix ../stratum-dot run e2e:build
node --import tsx scripts/m26.e2e.mjs
```

La prueba usa un perfil temporal, dos conversaciones nuevas, `stratumd` y una
caja sin red. Simula la API HTTP de Telegram y el proveedor del modelo. El
proveedor pide ejecutar `stratum-read` y obtiene de su salida el código aleatorio
de cada documento. Se comprueba que el DOCX de Telegram aparece en Dot, que
cancelar el PDF no lo copia y que, tras confirmarlo y enviar el borrador, la
respuesta llega a ambos clientes. También revisa el orden del lote en el borrador,
los bytes de ambas copias y que no se envíen automáticamente. Para guardar
capturas de la ventana de Dot,
define `STRATUM_E2E_SHOTS` con una ruta absoluta antes de lanzar el script.

**Verificación adicional del 25 de diciembre de 2026 en Windows.** En una
ejecución independiente con la caja v18, el bot subió un DOCX sintético a
Telegram. Se simuló la llegada del mensaje al canal con el identificador de
archivo que devolvió Telegram. La descarga y los envíos al chat privado fueron
reales. En otra conversación se arrastró un PDF a Dot, se canceló la primera
oferta y se confirmó la segunda. En ambos casos `deepseek-v4-flash` eligió
`stratum-read`, que terminó con código 0, y recuperó el código correcto del
archivo. La prueba automatizada anterior sigue sin contactar con Telegram.

## Funcionamiento general de Dot

Cockpit de escritorio de Stratum: una ventana pequeña y una bandeja desde las que ver qué
sesiones hay, en qué están, pausar, reanudar, cancelar o redirigir sus runs, **conversar con
Stratum** —abrir una sesión en el daemon y hablar con ella— y **contestar lo que una sesión
espera de una persona**: aprobaciones, preguntas y planes.

> **Base técnica desde M9.** Shell nativo con Tauri v2, conectado a `stratumd` por el Stratum Protocol
> v1: descubre el daemon (o lo arranca), observa las sesiones vivas —las del daemon y las que
> publica la CLI—, sobrevive a sus caídas, da cuatro órdenes (`pause`, `resume`, `cancel`,
> `steer`), abre sesiones alojadas en el daemon y conversa con ellas (M7, §12) y, desde M8,
> **resuelve aprobaciones, preguntas y planes de cualquier sesión visible** con una autoridad
> de aprobar separada de su conexión normal y mantenida fuera del webview (§13). M9 lo
> endurece (§14): **cada resolución sensible exige una confirmación nativa**, el lado nativo
> verifica con el sistema quién atiende el canal antes de enviar credenciales, el endpoint y el
> socket son privados, y las colas están acotadas. Con M10 (§15), una sesión de la terminal que
> pasa a alojarse en el daemon se sigue viendo como **la misma** y se puede conversar con ella.
> Con M12 (§16), Stratum Desktop pasa a ser un cliente hermano que **comparte el enlace nativo**
> (`dot-link`, con su propio perfil); Dot no cambia de comportamiento.
> Sin trazas todavía. Contrato:
> `docs/protocol.md`. Producto: `docs/PRD_STRATUM_DOT.md`. Fronteras entre clientes:
> `docs/STRATUM_CLIENT_ARCHITECTURE.md`.

Las reglas que M8 y M9 no rompen:

```text
Dot = cliente        stratumd = plano de control        SessionHost = runtime

webview = UI no confiable    lado nativo = frontera de autoridad    stratumd = árbitro

webview pide  →  lado nativo comprueba  →  la persona confirma (nativo)  →  stratumd arbitra
```

**Dot es un cliente.** No es un segundo runtime, ni un segundo `EventHub`, ni un sidecar, ni
una API paralela: todo lo que sabe y todo lo que hace pasa por el protocolo, como
`stratum ps` o `stratum approvals`. Se puede cerrar, matar o desinstalar sin que cambie nada:

```text
cerrar Dot  →  las sesiones siguen · los runs siguen · las aprobaciones siguen · el daemon sigue
```

## 1. Arquitectura

```text
┌──────────────────────────── Stratum Dot ────────────────────────────┐
│  webview (React)        src/                                         │
│    screens/ components/     pintan                                   │
│    stores/                  proyección para pintar (no es la verdad) │
│    protocol/                el contrato, reexportado + validar/aplicar│
│    bridge/                  la frontera: comandos tipados y eventos   │
│        │  invoke `dot_*`            ▲  `dot://event`                 │
│  ──────┼────────────────────────────┼──────── frontera de confianza ─│
│        ▼                            │                                │
│  Rust   src-tauri/src/      ventana, bandeja, comandos (lista blanca)│
│         crates/dot-link/    cliente del protocolo, sin Tauri         │
└─────────────────────────────────┬───────────────────────────────────┘
                                  │ Stratum Protocol v1 — NDJSON sobre
                                  │ named pipe / unix socket (sin TCP)
                                  ▼
                              stratumd
                       ┌──────────┴──────────┐
                sesiones del daemon     sesiones pares (CLI)
```

| Pieza | Dónde | Qué hace | Qué no hace |
|---|---|---|---|
| `dot-link` | `stratum-dot/crates/dot-link/` | Descubrir, conectar, `core.hello`, suscripciones, reconexión, relevar cuatro órdenes y cuatro llamadas (abrir sesión, iniciar run, listar perfiles y modelos). Y, aparte, el **broker de aprobador** (`approver.rs`): su propia conexión, solo para resolver (§13) | Interpretar DTOs, reducir eventos, depender de Tauri |
| Shell | `stratum-dot/src-tauri/` | Ventana, bandeja, instancia única, comandos `dot_*`, emitir `dot://event`, la **ventana de desbloqueo** (`unlock.rs`) | Hablar el protocolo por su cuenta |
| `bridge/` | `stratum-dot/src/bridge/` | Único punto que toca Tauri; reparte cada evento a su store | Lógica del protocolo |
| `protocol/` | `stratum-dot/src/protocol/` | Reexporta el contrato; valida y aplica; cómo se lee una foto | Tipos o reglas propias |
| `stores/` | `stratum-dot/src/stores/` | `connectionStore`, `sessionStore`, `uiStore` | Ser fuente de verdad; persistir estado del runtime |

### Decisión de transporte: cliente nativo en Rust, sin sidecar

Se evaluaron dos formas de hablar con `stratumd`:

- **A. Cliente nativo en Rust** (elegida): Tauri → pipe → `stratumd`.
- **B. Sidecar Node** que reutiliza `StratumClient`: Tauri → IPC privado → Node → `stratumd`.

B no duplicaba nada del cliente, pero metía en Dot un proceso Node permanente —y con él un
segundo contrato privado (Rust ⇄ sidecar), el empaquetado de un runtime (el SEA de Desktop
pesa decenas de MB; el objetivo de M6 es un instalador < 15 MB) y, sobre todo, **el sitio
equivocado para las credenciales**: la respuesta a Q2 (§7) pasa por que quien sostenga la
autoridad de aprobar sea un proceso nativo capaz de comprobar la identidad del otro extremo
del pipe, que es justo lo que Node no puede hacer.

A obliga a escribir en Rust lo que el cliente necesita, así que se acotó para que no se
convierta en «un segundo protocolo»:

| Lo que sí está en Rust | Equivalente en el cliente Node |
|---|---|
| Framing NDJSON (`framing.rs`) | `ipc/framing.ts` |
| Descubrimiento, con los cinco resultados (`discovery.rs`) | `client/discovery.ts` |
| Sobre de los mensajes y lista cerrada de métodos (`wire.rs`) | `protocol/messages.ts` |
| Handshake, reconexión, ciclo de vida (`link.rs`) | `client/client.ts`, `handshake.ts` |
| Reglas de entrega: duplicados, huecos, fragmentos tardíos (`subscriptions.rs`) | `client/subscriptions.ts` |

| Lo que **no** está en Rust | Dónde está |
|---|---|
| Los DTOs (`ProtocolSession`, `ProtocolRun`, eventos…) | `stratum-cli/src/protocol/`, importado por el webview |
| Validación campo a campo | `protocol/schemas.ts` (Zod), en `src/protocol/apply.ts` |
| Cómo un evento cambia una foto | `applySessionEvent` (`protocol/reduce.ts`) |
| `RunRegistry`, `EventHub`, `ApprovalCenter`, `PauseController` | En el daemon y en el runtime. Dot no tiene equivalente |

Rust solo lee de cada mensaje el **sobre** (`id`, `method`, `result`/`error`,
`subscriptionId`) y los **campos de orden** de un evento (`seq`, `after`, `sessionId`, y `type`
para saber qué sesiones existen). No hay en Rust un solo `struct` con la forma de una sesión o
de un run, ni el nombre de un evento de run, tool o mensaje: un cambio en esos DTOs no toca
`dot-link`. Lo fijan los tests de arquitectura (§8).

**Desviación respecto al PRD (§17).** El PRD decía que el webview no importaría
`protocol/schemas.ts`. Lo importa: la validación campo a campo tiene que estar en algún
sitio, y repetir 800 líneas de Zod en `serde` era exactamente la duplicación que se quería
evitar. `schemas.ts` es puro (solo importa `zod`; `protocol/purity.test.ts` lo recorre) y el
test de arquitectura de Dot comprueba que desde lo que importa no se alcanza Node.

### Una suscripción por sesión viva

Dot mantiene una suscripción `overview` y **una suscripción `session` por cada sesión viva**:

- `overview` solo se usa para saber **qué sesiones existen** (su foto de conjunto y los
  eventos `session.opened` / `session.closed`).
- El estado de cada sesión —también el que enseña la lista— sale de **su** foto y de **sus**
  eventos, con `applySessionEvent`.

Así hay un único reductor, el del contrato. La alternativa (pintar la lista con los eventos
de `overview`) habría exigido un segundo reductor en Dot para saber el estado del run de cada
sesión, que la foto de conjunto no trae. El coste son N suscripciones en vez de una, con N
pequeño; por encima de 64 sesiones vivas las siguientes no se siguen (y se registra).

Solo la sesión **enfocada** (la seleccionada) se suscribe con `volatile: true`: es la única
que recibe el texto según se genera.

## 2. Ciclo de vida de la conexión

`ConnectionState` es una máquina de estados (`dot-link/src/state.rs`), no un conjunto de
booleanos, y es lo único que la interfaz sabe de la conexión:

```text
starting ──► connecting ──► connected ──► reconnecting ──► connected
   │             ▲                              (el daemon volvió)
   ▼             │
daemon-starting ─┘            incompatible · error
```

| Estado | Significa | Cómo se sale |
|---|---|---|
| `starting` | Dot acaba de abrir (o se pulsó *Retry*) | Solo |
| `daemon-starting` | No había daemon y se está ejecutando `stratum daemon start` | Solo |
| `connecting` | Hay endpoint: conectando y saludando | Solo |
| `connected` | Handshake hecho. Lleva versión del daemon, protocolo y capacidades **concedidas** | Si se pierde la conexión |
| `reconnecting { attempt }` | Hubo conexión y se perdió. Se reintenta con espera creciente (250 ms → 5 s), releyendo el endpoint cada vez | Cuando el daemon vuelve |
| `incompatible` | El daemon habla otra versión del protocolo | *Check again*, o si aparece **otro** daemon |
| `error { message }` | No hay conexión ni se está estableciendo (no se pudo arrancar el daemon, lo rechazó…) | *Retry*, o solo si aparece un daemon |

### Descubrimiento

`~/.stratum/daemon/endpoint.json`, **solo lectura**, con los mismos resultados que el cliente
Node: `found`, `absent`, `stale` (el pid ya no existe), `invalid` (el motivo nombra el campo,
nunca el valor: el fichero lleva el token) e `incompatible`. No se asume ningún host ni
puerto: **no hay TCP**. El directorio personal se resuelve como lo hace Node
(`USERPROFILE` / `HOME`), que es quien publica el fichero.

### Arranque del daemon

Dot es una aplicación persistente, así que —a diferencia de la CLI, donde
`daemon.autoStart` es `false`— **arranca el daemon si no hay ninguno**. Lo hace con el comando
oficial y con nada más:

```text
stratum daemon start
```

No hay un lanzador propio: Dot no escribe `endpoint.json`, no elige el pipe ni conoce
`stratum daemon run`. `stratum daemon start` lanza `stratumd` desligado, de modo que
**sobrevive a Dot**. Reglas:

- Se arranca **una vez por intento explícito**: al abrir Dot y al pulsar *Retry*.
- **Nunca al reconectar.** Si había conexión y se perdió, Dot espera a que el daemon vuelva;
  si alguien lo paró con `stratum daemon stop`, no se le lleva la contraria.
- Si el comando falla (no está instalada la CLI, no arranca a tiempo), queda en `error` con el
  motivo, y se recupera solo en cuanto aparece un daemon (AC-7).
- **Dot nunca apaga el daemon.** No existe en su código el método `core.shutdown`.

`STRATUM_DOT_CLI` elige la CLI en lugar de `stratum` del `PATH` (un ejecutable, o un `.js` que
se lanza con `node`): para desarrollo y tests. `STRATUM_DOT_NO_AUTOSTART=1` desactiva el arranque.

### Reconexión y fotos

```text
conectado → el daemon muere → Dot sigue abierta, «Reconnecting…», con lo último que sabía
          → el daemon vuelve → handshake → suscripciones reabiertas → una foto por sesión
```

- **La foto es la autoridad.** Toda suscripción de sesión se abre **pidiendo foto** (nunca
  `sinceSeq`), al conectar y al reconectar: el estado local se **sustituye**, no se reconstruye
  con eventos antiguos ni se fusiona.
- Un hueco de `seq` (o un evento que el webview no puede validar) → se cambia la suscripción
  por otra que empieza con foto. Nunca se «remienda».
- Mientras no hay conexión **no se borra la interfaz**: se ve lo último conocido, atenuado y
  marcado *last known*, con los controles deshabilitados.
- **Reconectar no es reintentar.** Una orden enviada y sin respuesta tiene resultado
  **desconocido** (`kind: 'unknown'`): se dice, y no se reenvía. Sin conexión, una orden falla
  en el acto (`not-sent`); no se encola.
- Tras reiniciarse el daemon, una sesión de terminal tarda un momento en volver a registrarse:
  la lista queda vacía un instante y la sesión reaparece **seleccionada**, como estaba.
- `incompatible` y `PROTOCOL_MISMATCH` **no** entran en bucle: un intento, y a esperar. Lo
  mismo con un token rechazado (`UNAUTHORIZED`): no se insiste contra el mismo daemon.

## 3. Frontera nativo / webview

El webview es contenido: pinta texto que viene de un modelo. Por eso no tiene nada que pueda
filtrar ni nada con lo que pueda conectarse por su cuenta.

**Lo que el webview nunca recibe**: el token de `endpoint.json`, la ruta del pipe, la ruta del
endpoint, la clave de aprobador (ni nada derivado de ella), variables de entorno. La clave se
teclea en otra ventana, que no es este webview (§13.2). El token vive en un tipo (`Token`) que
no se serializa ni se imprime, y solo sale hacia `core.hello`. Lo que cruza al webview es
`DotEvent`, que por construcción no lo lleva; un test lo comprueba contra todo lo emitido y
contra el log.

**Lo que el webview puede pedir** — la lista completa (`src/bridge/native.ts` ⇄
`src-tauri/src/commands.rs`):

| Comando | Para qué |
|---|---|
| `dot_attach` | La interfaz está lista: recibe el estado y una foto de cada sesión |
| `dot_retry` | Volver a empezar (descubrir, arrancar, conectar) |
| `dot_focus_session` | Qué sesión se mira |
| `dot_resync_session` | Pedir una foto nueva de una sesión |
| `dot_pause_run` · `dot_resume_run` · `dot_cancel_run` · `dot_steer_run` | Las cuatro órdenes |
| `dot_open_session` | Abrir una sesión **alojada en el daemon**: `cwd?`, `agent?`, `provider?`, `model?` (M7) |
| `dot_start_run` | Un mensaje: un run nuevo de esa sesión (M7) |
| `dot_list_agents` · `dot_list_models` | Qué se puede elegir al abrir, según el daemon (M7) |
| `dot_approver_status` · `dot_approver_unlock` · `dot_approver_lock` | Estado de la autoridad de aprobar; abrir la ventana de desbloqueo; soltarla (M8). Ninguno recibe ni devuelve la clave |
| `dot_approve` · `dot_deny` · `dot_answer_questions` · `dot_decide_plan` | Resolver **una** solicitud de **una** sesión (M8). Los atiende el broker, con su conexión |
| `dot_set_attention` | Cuánto se enseña pendiente, para la bandeja (M8). Solo un contador |
| `dot_hide` · `dot_quit` | Ocultar la ventana · salir de Dot |

No existe un `rpc(method, params)` genérico. En Rust, los métodos del protocolo que se pueden
enviar son **dos** `enum` cerrados, uno por conexión (`wire.rs`):

- `MainMethod` (la conexión principal): `core.hello`, `events.subscribe`, `events.unsubscribe`,
  `runs.pause`, `runs.resume`, `runs.cancel`, `runs.steer` y, desde M7, `runs.start`,
  `sessions.open`, `agents.list` y `models.list`.
- `ApproverMethod` (la conexión de aprobador, M8): `core.hello`, `approvals.resolve`,
  `questions.answer` y `plans.decide`.

Cada conexión solo sabe escribir los suyos (el rasgo `WireMethod` está sellado y `Conn::request`
de `link.rs` solo acepta `MainMethod`): no compila mandar una aprobación por la principal ni un
`runs.*` por la de aprobador. Siguen fuera de las dos, a propósito: `core.shutdown`,
`sessions.close`, `sessions.set*` y `jobs.cancel`.

**Cada comando, solo desde su ventana.** Los comandos están declarados en el manifiesto de
`src-tauri/build.rs`, así que cada uno exige un permiso, y la única capacidad
(`capabilities/default.json`) es de la ventana `main`. La ventana de desbloqueo no tiene
ninguna: no puede invocar nada. Los de aprobador comprueban además que los pide `main`.

Los cuatro comandos de M7 devuelven el `result` del daemon **sin interpretar**: Rust no sabe
qué forma tiene una sesión, un run, un perfil o un modelo. El webview lo valida con los schemas
del contrato (`src/protocol/results.ts`), igual que una foto o un evento.

`dot_open_session` acepta cuatro textos opcionales y nada más. **No hay forma de pasar
variables de entorno a una sesión desde el webview** —el comando no tiene ese parámetro, y
`dot-link` no sabe escribir un `env`—, ni un `resume`, ni `readOnly`. El directorio es un
texto: Dot no lo abre, no lo lista y no comprueba que exista; eso lo hace el daemon.

**Lo que llega al webview** — un solo canal, `dot://event`, que conserva el orden:

| Evento | Contenido |
|---|---|
| `connection` | `ConnectionState` |
| `sessions` | Ids de las sesiones vivas. **Sustituye** |
| `snapshot` | Foto de una sesión. **Sustituye** |
| `events` | Eventos posteriores, en orden y sin repetidos |

Nunca tramas NDJSON. Los DTOs llegan **ya redactados por el anfitrión de la sesión** (el
protocolo no lleva parámetros crudos de tools, ni entorno, ni config) y el webview los pasa
por los schemas del contrato antes de guardarlos: lo que no es del contrato se descarta, y lo
que no valida no se pinta. De una tool se enseña su `description` acotada, nunca sus argumentos.

Permisos del webview: `core:default` y sus comandos `dot_*`, uno a uno, y nada más. Sin
sistema de ficheros, sin shell, sin diálogos, sin red (CSP `default-src 'self'`).

Lo único que se guarda entre arranques son **preferencias de interfaz**: geometría de la
ventana (`tauri-plugin-window-state`) y, en `localStorage`, la última sesión seleccionada y el
último directorio con el que se abrió un chat. Nunca fotos, estado de un run, **la
conversación**, un borrador, ni credenciales.

## 4. Roles y capacidades

La conexión principal de Dot pide **`operator`** (`observe` + `control`) y nada más: no pide
`approver` y nunca lleva una `approverKey`. La autoridad de aprobar es **otra conexión**, del
broker nativo, que pide solo `approver` y existe solo mientras la persona la desbloquea (§13).

**M7 no añade ninguna capacidad.** Abrir una sesión e iniciar un run exigen `control`, que es
exactamente lo que esa capacidad significa en el contrato desde M1 («conducir runs y sesiones:
abrir, cerrar, iniciar, cancelar…») y la que Dot ya tenía. Se valoró una capacidad más
estrecha para «crear sesiones» y se descartó: quien puede cancelar o redirigir el run de
cualquier sesión viva no gana autoridad por poder abrir una propia, y partir `control` habría
cambiado lo que conceden `stratum run --detach` (M10) y los clientes de texto sin proteger nada.
Lo que sí está separado sigue estándolo: `observe` no abre (un observador recibe `FORBIDDEN`),
`host` es excluyente y tampoco, y `approve` no sale de esta conexión.

La interfaz usa las capacidades **concedidas**, no las pedidas: sin `control` (o sin conexión,
o con el anfitrión de la sesión desconectado) los controles están, deshabilitados, y dicen por qué.

La autoridad de aprobar **no** se mezcla en esta conexión: es la del broker (§13.1).

## 5. Lo que se ve y lo que se puede hacer

**Lista** (el `stratum ps --watch` visual): título, estado, perfil, modelo, anfitrión
(`daemon`, o `cli (peer)`), tiempo del run, pendientes y directorio. La misma fila para las
sesiones del daemon y las de una terminal: solo cambia `host.kind`. Arriba, **+ New chat**.

**Una sesión** tiene una cabecera (título, estado, perfil, modelo, anfitrión, directorio), los
controles de su run, dos pestañas y, abajo, el campo para escribirle:

- **Chat** — la conversación (§12): lo que se le dijo, lo que contestó, qué tools usó, lo que
  está escribiendo ahora y lo que espera de una persona.
- **Activity** — la vista de M6, intacta: run (estado, duración, `stopReason`), anfitrión,
  perfil, modelo y provider, directorio, target y entorno, contexto, tokens (`n/a` si el
  backend no los reporta: no se estiman), jobs, tools, lo pendiente, las últimas tool calls y un
  registro de actividad reciente.

Las dos pestañas valen para las sesiones del daemon y para las de una terminal. Lo que cambia
es qué se les puede pedir (ver *El campo de escritura*, §12.3).

**Estados**: los del contrato y ninguno más — `running`, `waiting_approval`, `waiting_input`,
`paused`, `queued`, `idle`, `completed`, `failed`, `cancelled`, `interrupted`, `detached`.

- **`detached` no es un fallo.** Una sesión cuyo anfitrión perdió la conexión se ve
  *Detached*, con su último estado conocido, y nunca en rojo ni como *Failed*.
- **`pause-requested` no existe** como estado: es interno del runtime.
- Una tool `pending` o `running` se rotula **«Active»**, no «Executing»: `tool.started` se
  publica al conocerse la llamada, que puede estar esperando una aprobación o una pausa
  (deuda conocida del protocolo, §16 de `protocol.md`).
- El texto parcial es **volátil**: se pueden perder fragmentos. `message.completed` y la foto
  mandan; el estado es el mismo con todos los fragmentos o con ninguno.

**Órdenes** — siempre por el protocolo, y **sin actualización optimista**:

```text
clic en Pause → runs.pause → «Pause requested…»        (aviso local, no es run.status)
              → el runtime alcanza un punto seguro → run.updated → «Paused», botón Resume
```

| Orden | Se envía | La interfaz cambia cuando |
|---|---|---|
| Pause | `runs.pause { sessionId, runId }` | llega `run.status: paused` |
| Resume | `runs.resume { sessionId, runId }` | llega `run.status: running` |
| Cancel (con confirmación) | `runs.cancel { sessionId, runId }` | llega `run.cancelled`. La sesión no se quita de la lista |
| Steer | `runs.steer { sessionId, text }` | — (el campo se vacía solo si quedó `accepted`) |

| New chat | `sessions.open { cwd?, agent?, provider?, model? }` | el daemon publica la sesión (`session.opened` + su foto). Hasta entonces, «Opening session…» |
| Send (sesión parada) | `runs.start { sessionId, input }` | llega `run.started`: el mensaje aparece en la conversación. Hasta entonces, «Sending…» |

Con `runId`, una orden sobre un run que ya no es el vigente contesta `STALE_STATE` en lugar de
aplicarse a otro. Steering con el run en pausa se acepta y **no reanuda**: la interfaz lo dice.
Una sesión de terminal conserva su entrada en su terminal; lo que se envía desde Dot es steering.

«← Sessions» **deja de mirar** una sesión; no la cierra. Dot no tiene cómo cerrar una sesión
(`sessions.close` no está en su lista de métodos): si algún día lo hace, será una acción
explícita y confirmada, no una X.

**Teclado**: `Ctrl/Cmd+N` abre un chat nuevo; `Ctrl/Cmd+K` lleva al campo de escritura;
`Enter` envía y `Shift+Enter` es una línea nueva; `Esc` suelta el campo y, si no hay ninguno
enfocado, oculta la ventana.

## 6. Ventana, bandeja e instancia única

- **Cerrar la ventana** la oculta en la bandeja. **Quit Dot** (en la bandeja y en *System*) termina Dot. Ninguna de las dos cosas toca el daemon.
- **Bandeja**: *Open Stratum Dot* · *Sessions: N* (informativo) · *Waiting for you: …*
  (informativo, M8) · *Open Approval Center* · *Quit Dot*. Clic izquierdo abre la ventana.
  Ninguna función depende de ella, y desde ella no se aprueba nada (§13.7).
- **Sin bandeja** (o con `STRATUM_DOT_NO_TRAY=1`): cerrar la ventana sale de Dot —si no, no
  habría por dónde volver— y `Esc` minimiza en vez de ocultar.
- **Una instancia por usuario** (`tauri-plugin-single-instance`): abrir Dot otra vez enfoca la
  ventana que ya hay y la segunda sale.
- La ventana funciona compacta (por debajo de 720 px, lista **o** detalle) y ancha (lista y detalle).

**Q4 — bandeja en Linux.** Tauri usa `libayatana-appindicator`: en GNOME sin la extensión
AppIndicator el icono no aparece aunque crearlo no falle, y eso no se puede detectar desde la
app. Por eso *Quit Dot* está también en la ventana y relanzar Dot la trae al frente. Si la
librería falta, crear la bandeja puede acabar en pánico: se captura y Dot sigue sin ella.
Comprobado en Windows 11; en Linux queda por probar en un escritorio real (ver §9).

## 7. Q2: lo que hay y lo que no

Ni M6, ni M8, ni M9 **cierran** Q2 para procesos del mismo usuario (`PRD_STRATUM_DOT.md` §22:
verificar la identidad del proceso al otro lado del canal), y Tauri por sí solo no la arregla:
un proceso del mismo usuario sigue pudiendo leer `endpoint.json` y conectarse como cualquier
cliente. Lo que se ha ido poniendo en **el sitio** que M6 dejó preparado:

```text
webview            nunca ve una credencial; pide qué resolver                  (M6–M8)
   │
lado nativo        conexión principal: operator                               (M6/M7)
   │               conexión de aprobador, aparte, bajo demanda                 (M8, §13)
   │               confirmación nativa de cada resolución sensible             (M9, §14.1)
   ▼               el sistema dice quién atiende el canal antes de enviar nada  (M9, §14.3)
stratumd           carpeta, endpoint y socket privados                         (M9, §14.4)
```

Qué protege M9, qué verifica el sistema operativo y qué sigue dentro del mismo dominio de
confianza, por separado: §14.3.

## 8. Tests

| Qué | Dónde | Cómo se ejecuta |
|---|---|---|
| Framing, descubrimiento, sobre, reglas de entrega, estados | `crates/dot-link/src/*.rs` | `cargo test -p dot-link` |
| El enlace contra un **daemon de pruebas sobre un pipe real**: conectar, arrancar el daemon, huecos, foco, reconexión, órdenes, resultado desconocido, incompatible, cerrar sin tocar nada, el token no sale | `crates/dot-link/tests/link.rs` | ídem |
| Validar y aplicar con el reductor del contrato; pérdida de fragmentos; eventos de un tipo futuro | `src/protocol/apply.test.ts` | `npm run test:run` |
| Del lado nativo a los stores: la foto sustituye, hueco → foto, `detached` | `src/bridge/connect.test.ts` | ídem |
| La interfaz: Pause sin optimismo, steer en pausa, cancel, sin conexión, incompatible, teclado | `src/app/App.test.tsx` | ídem |
| **El chat** (M7): chat nuevo sin sesión fantasma, enviar sin optimismo, fragmentos perdidos, reconexión a mitad de un mensaje, resultado desconocido sin reenvío, preguntar ≠ redirigir, dos chats que no se cruzan, sesión que desaparece, markdown sin HTML | `src/app/Chat.test.tsx` | ídem |
| **El centro de aprobaciones** (M8): sin autoaprobar, bloqueado sin poder resolver, foco fuera de *Approve*, Enter/Esc que no deciden, frase exacta, `allow-all` solo cuando vale, otro llegó antes, resultado desconocido sin reenvío, caducada/cancelada, aprobar ≠ reanudar, broker caído, reconexión, sesión sin anfitrión, preguntas, planes, varias sesiones, orden | `src/app/HumanInput.test.tsx` | ídem |
| **El broker de aprobador** (M8) contra el daemon de pruebas: otra conexión y bajo demanda, rol y capacidad comprobados, clave mala (genérico, sin bucles, conexión nueva), bloquear, caducar, conexión caída sin reconectar sola, daemon nuevo, `ALREADY_RESOLVED`, id de otra sesión, resultado desconocido, la clave no sale | `crates/dot-link/tests/approver.rs` | `cargo test -p dot-link` |
| **Arquitectura** (sobre el código) | `tests/architecture.test.ts` | `npm run test:run` |
| **Daemon real**, sin ventana: `dot-probe` (el mismo enlace) contra `stratumd`, `stratum run` y una sesión del daemon | `scripts/smoke-real.mjs` | `npm run smoke:real` |
| **Chat contra un daemon real** (M7), sin ventana: abrir, conversar en varios turnos, `BUSY`, cerrar y reabrir Dot, dos chats, convivencia con una sesión de terminal, muerte del daemon | `scripts/smoke-chat.mjs` | `npm run smoke:chat` |
| **Aprobar contra un daemon real** (M8), sin ventana: clave mala y buena, aprobar y la tool corre, denegar, id de otra sesión, frase de un entorno de producción, `allow-all` por sesión, preguntas, planes, dos Dot a la vez, pausa (y pausa + steering), cerrar y reabrir Dot, reinicio del daemon, bloquear, la clave en ningún fichero | `scripts/smoke-approvals.mjs` | `npm run smoke:approvals` |
| **La terminal contra Dot** (M8): `stratum run` en un pty de verdad con su prompt local; gana Dot / gana la terminal | `scripts/smoke-terminal.mjs` | `npm run smoke:terminal` |
| **La app de verdad**, en su ventana, con tauri-driver | `e2e/dot.e2e.mjs` (M6) · `e2e/chat.e2e.mjs` (M7) · `e2e/approvals.e2e.mjs` (M8) · `e2e/assistant.e2e.mjs` (M14) | `npm run e2e` |

En el contrato y el daemon (`stratum-cli`, `npm test`): `protocol/transcript.test.ts` (la
conversación como función de los eventos, sus límites y que una foto al límite cabe en una
trama) y `daemon/daemon-chat.test.ts` (varios turnos con contexto, un run a la vez, dos chats,
`cwd` por defecto y validado, `maxSessions`, quién puede abrir e iniciar, `env` del cliente
ignorado, `models.list`/`agents.list` sin secretos).

Invariantes que comprueba `tests/architecture.test.ts`: Dot solo importa de
`stratum-cli/src/protocol/` (y de ahí no se alcanza el runtime ni Node); ningún fichero nombra
`SessionHost`, `StratumAgent`, `EventHub`…; no hay otro reductor, ni en TS ni en Rust; solo
`bridge/native.ts` toca Tauri y cada comando es un literal registrado en Rust (no hay RPC
genérico); el webview no lee el endpoint, no usa Node ni red, y no guarda más que dos
preferencias; `dot-link` no depende de Tauri; los métodos salen de la lista cerrada; no hay
`core.shutdown`, ni aprobaciones, ni otro rol que `operator`; no hay TCP; y Dot no escribe el
endpoint ni lanza un daemon por su cuenta. Desde M8: dos listas de métodos, una por conexión,
sin solaparse (salvo el saludo); `"approver"` y `approverKey` solo en `approver.rs` y
`secret.rs`; la principal no conoce al broker ni el broker los métodos principales; el broker
exige `approve` concedido; `ApproverSecret` sin `derive`, sin `Clone`/`Debug`/`Serialize` y con
`Zeroizing`; en el shell solo `unlock.rs` crea uno y ningún comando lo recibe; cada comando
declarado en `build.rs` y concedido uno a uno a `main` (y la ventana de desbloqueo en ninguna
capacidad); ningún campo de contraseña en el webview; y solo `app/resolve.ts` pide resolver
(una sola tarjeta, `InteractionCard`). Desde M7, además: `dot_open_session` solo acepta
`cwd`, `agent`, `provider` y `model` (ni `env`, ni `resume`), y el lado nativo no toca el
sistema de ficheros por un directorio que le pasen; no existe `sessions.close` ni
`sessions.set*` en Dot; la conversación no se guarda ni se reconstruye en Dot (nadie trata
`message.delta` / `message.completed` por su cuenta, no hay un store de mensajes y lo que se
pinta es `snapshot.messages`); el webview no nombra la configuración de un provider; y no hay
`innerHTML` ni equivalente.

`dot-probe` (`crates/dot-link/src/bin/dot-probe.rs`) es el enlace de Dot con la interfaz
cambiada por líneas JSON: permite probar contra un daemon real sin automatizar una ventana.

## 9. Limitaciones conocidas

- **Sin trazas y sin cerrar sesiones**: posteriores. Límites propios del chat: §12.8; del
  centro de aprobaciones: §13.11.
- **Sesiones guardadas (*History*)**: el daemon ya las lista (`sessions.list`) y las monta con
  `sessions.open { resume }` (`protocol.md` §19.4); Dot todavía no las enseña.
- Una tool vetada por el runtime (también la descartada por steering) llega como
  `tool.blocked` con su `source` desde Contrato-1 (`protocol.md` §13.6).
- **`tool.started` no es «ejecutándose»** (ver §5).
- **El entorno de una sesión del daemon arrancado por Dot es el de Dot** (el de la sesión
  gráfica, no el de una terminal): es Q1 del PRD, sin cambios en M6.
- **Dot necesita la CLI instalada** para arrancar el daemon (`stratum` en el `PATH`, o la de
  `STRATUM_DOT_CLI`); el instalador no la lleva dentro (decidido en M23). Sin ella funciona
  como observador de un daemon que arranque otro. Si no había daemon y no encuentra la CLI, el
  enlace lo dice con un motivo con tipo (`ConnectionState::Error { reason: CliMissing }`, que
  sale del `LaunchError::CliMissing` del lanzador, no del texto), y Dot enseña cómo instalarla
  (`npm install -g stratum-cli`, Node.js 22 o posterior) con *Retry*.
- **Linux**: `dot-link` y sus tests cubren el unix socket; la app (bandeja, instancia única,
  ocultar al cerrar) está comprobada en Windows y pendiente de un escritorio Linux real (Q4).
  macOS queda fuera de v1.
- **Desfase de versiones** Dot ↔ daemon dentro de la v1 (M23): cada app lleva su versión
  (comparar Dot 0.3 con la CLI 0.15 no dice nada), así que lo que se compara es la
  **revisión del protocolo** (`STRATUM_PROTOCOL_REVISION`, `docs/protocol.md` §4). El daemon la
  anuncia en `core.hello` (`server.revision`); `dot-link` la lee y la deja en
  `ConnectionState::Connected.server_revision` (`serverRevision`, `null` si el daemon es de
  antes de anunciarla: cuenta como revisión 0). Dot no manda la suya (el `client` del `hello`
  es estricto y un daemon viejo lo rechazaría). `protocol/revision-skew.ts` (puro,
  `compareRevision` del contrato) da un aviso «The Stratum daemon is older than this Dot»
  (con cómo reiniciar el daemon) o «This Dot is older than the Stratum daemon»; se pinta como
  banner persistente bajo la cabecera (`ConnectionBanner`, conectado) y como fila local al
  principio de *Health* (`revision.skew`, `warn`, sin pedir nada al daemon). **Solo informa**:
  nunca decide si se conecta, reconecta ni reinicia nada. Un evento de un tipo que Dot no
  conoce sigue avanzando la secuencia sin aplicarse. Desktop usa el mismo estado con su
  propio texto, en español. Tests: `protocol/revision-skew.test.ts`, `App.test.tsx`,
  `Health.test.tsx`, `state.rs` y `tests/link.rs`.
- **Auto-update y firma (M23)**, como Desktop: `tauri-plugin-updater`, con la misma clave
  minisign (la pública en `tauri.conf.json`) y el manifiesto en la release fija `dot-updater`
  (`latest.json`), que escribe `dot-release.yml` al crear la pre-release `dot-vX.Y.Z`, en el
  mismo job (una release creada con `GITHUB_TOKEN` no dispara `release: published`). El
  webview no tiene permisos del plugin: pregunta con `dot_update_check` e instala con
  `dot_update_install` (`src-tauri/src/updates.rs`). Comprueba solo a los 5 s de arrancar y
  cada 12 h, en silencio; a mano, desde *System* (*Check for updates*). Nunca instala sin que la
  persona lo pida (*Install and restart*); *Later* aparca esa versión (la única preferencia
  nueva: `stratum-dot.dismissedUpdate`). Antes de instalar se guarda la geometría de la
  ventana. El daemon y sus sesiones siguen mientras Dot se reinicia. La firma Authenticode es
  opcional mientras no haya `WINDOWS_CERTIFICATE`: sin ella, SmartScreen avisa. Tests:
  `src/app/Updates.test.tsx` y `tests/architecture.test.ts`.

### Deuda menor (no bloquea M6)

- **Canal de órdenes sin tope.** El canal interno entre la app y el actor del enlace
  (`link.rs`) es un `mpsc::unbounded_channel()`. Lo alimentan solo los comandos `dot_*` de una
  interfaz, así que en la práctica no crece, pero no tiene límite formal.
- **Tope de 64 sesiones seguidas** (`MAX_FOLLOWED_SESSIONS`). Por encima, las siguientes no se
  siguen y solo se registra en el log: la interfaz no lo dice.
- **Bandeja en GNOME/Wayland** sin probar en un escritorio Linux real (Q4, §6).

Deuda del **protocolo**, no de Dot: `tool.started` se publica antes de ejecutar (`protocol.md`
§13.6 y §16).

## 10. Convivencia con Stratum Desktop

Dos aplicaciones (`PRD_STRATUM_DOT.md` §9.5). Hasta M11, `stratum-desktop` tenía su sidecar y su
protocolo v9 y Dot no compartía nada con ella salvo el cliente WebDriver de pruebas. **Desde M12
(§16)** las dos son clientes hermanos del mismo `stratumd` y comparten el enlace nativo
(`dot-link`) y la capa cliente del contrato (`followSession`); no comparten estado, ni
identificador (`dev.stratum.dot` / `dev.stratum.desktop`), ni interfaz. La convergencia de
producto (si una es el modo compacto de la otra) queda fuera de M12.

## 11. Desarrollo

```bash
cd stratum-cli && npm ci && npm run build      # la CLI que Dot arranca en desarrollo
cd ../stratum-dot && npm ci

npm run test:native      # cargo test -p dot-link
npm run test:run         # vitest (frontend + arquitectura)
npm run smoke:real       # daemon real, sin ventana (M6)
npm run smoke:chat       # chat contra un daemon real, sin ventana (M7)
npm run smoke:approvals  # aprobar, contestar y decidir contra un daemon real (M8)
npm run smoke:terminal   # la terminal contra Dot por la misma aprobación (M8)

# La app, contra la CLI recién compilada:
STRATUM_DOT_CLI=../stratum-cli/dist/index.js npm run tauri dev

# E2E de la ventana (tauri-driver + driver nativo, como la suite de Desktop):
npx tauri build --debug --no-bundle && npm run e2e
```

Log de Dot: `dot.log` en la carpeta de logs de la app (`%LOCALAPPDATA%\dev.stratum.dot\logs`,
`~/.local/share/dev.stratum.dot/logs`). Cuenta arranque, descubrimiento, arranque del daemon,
conexión y desconexión, incompatibilidades, reconexiones y resincronizaciones. De una orden o
una llamada, su nombre (`control: pause`, `call: start-run`). Del broker (M8): cada intento de
desbloqueo y cómo acabó (`approver: unlock failed (UNAUTHORIZED)`), el ciclo de vida de su
conexión (`approver: locked (expired)`) y qué se resolvió y sobre qué solicitud
(`approver: resolve approve request=apr_…`). Nunca el token, la clave de aprobador, la frase de
una confirmación, las respuestas a una pregunta, entorno, el contenido de los eventos, el texto
de un mensaje ni el directorio de una sesión.

## 12. Chat (M7)

```text
Dot ── sessions.open ──► stratumd ── HostedSession ── SessionHost.create ── StratumAgent
Dot ── runs.start ─────► stratumd ── HostedSession.startRun ── host.run()
Dot ◄── foto + eventos ── EventHub ◄── SessionPublisher ◄── StratumAgent.observe()
```

Dot no ejecuta el agente, ni directamente ni a través de un sidecar: una sesión abierta desde
Dot es **una sesión del daemon como cualquier otra** (`HostedSession`, la de M2). No existe
una «sesión de Dot», ni un canal especial, ni una entidad «turno de chat»: un mensaje del
usuario es un **run** de una **sesión**.

### 12.1 Abrir una sesión

*New chat* abre un formulario con cuatro campos, todos opcionales:

| Campo | Viaja como | Si se deja vacío |
|---|---|---|
| Message | `runs.start`, después de abrir | Se abre la sesión sin run |
| Directory | `sessions.open.cwd` | El directorio por defecto del daemon: el *home* de su usuario |
| Agent | `sessions.open.agent` | Ninguno (`general`) |
| Model | `sessions.open.provider` + `.model` | Los de la configuración que aplique a ese directorio |

- **Lo que se puede elegir lo dice el daemon**: `agents.list { cwd }` (perfiles `primary` o
  `all`) y `models.list` (alias de provider + id de modelo; el de la configuración global va
  marcado `default`). Dot no lee `~/.stratum`, ni `.stratumrc.json`, ni sabe qué es una
  `baseUrl` o una API key: esos DTOs no las llevan.
- **El directorio lo valida el daemon**, no Dot: absoluto, existente, directorio y accesible
  para él (`INVALID_PARAMS` si no). El webview solo escribe un texto; no hay explorador de
  ficheros ni diálogo nativo, y el lado nativo no toca el disco por él.
- **El entorno de la sesión es el del daemon**: la copia que tomó al arrancar, más ese `cwd`
  (`protocol.md` §13.4). Nada del webview ni de Dot llega al entorno de una sesión;
  `sessions.open.env` sigue reservado y Dot no puede enviarlo.
- **Límites del daemon**: `daemon.maxSessions` (16). Al llegar, `sessions.open` contesta
  `UNAVAILABLE` y Dot enseña ese mensaje.
- **Sin sesión fantasma.** Dot no añade nada a su lista al abrir. Con el id que devuelve
  `sessions.open` solo hace dos cosas: seleccionarlo y pedir su texto en vivo. La sesión aparece
  cuando el daemon la publica; hasta entonces se ve «Opening session…». Si abrir falla, no
  queda nada a medias: ni fila, ni selección, y lo escrito sigue en el formulario.
- Perfil y modelo se eligen **al abrir**. Cambiarlos en una sesión viva (`sessions.set*`) no
  está en Dot.
- Abrir una sesión arranca sus servers MCP, así que tiene un plazo propio (90 s, frente a los
  10 s de una orden).

### 12.2 La conversación sale de la foto

Dot **no guarda la conversación**: ni en un store de mensajes, ni en `localStorage`, ni en
Rust. Lo que se pinta es, tal cual, lo que trae la foto de la sesión:

| De la foto | Qué es |
|---|---|
| `messages` | La conversación **cerrada**, de todos los runs de la sesión: lo que escribió el usuario (`user`), cada bloque del asistente (`assistant`), cada tool del agente principal con su estado (`tool`) y cómo acabó un turno que no terminó bien (`outcome`) |
| `messagesTruncated` | Se descartaron entradas antiguas: se dice («Earlier messages are not shown») |
| `partial.text` | Lo que el asistente está escribiendo **ahora**: efímero |

`messages` lo lleva el anfitrión de la sesión (su `SessionPublisher`) y es una **función pura
de los eventos de estado** (`applyTranscriptEvent`, en el contrato). `applySessionEvent` usa la
misma función, así que una foto y los eventos que la siguen dan siempre la misma conversación:
no hay un reductor de chat en Dot. Está acotada (`TRANSCRIPT_LIMITS`: 200 entradas, 12 000
caracteres por mensaje, 150 000 en total; lo más antiguo se va primero) y lo dice cuando recorta.

**Streaming.** El texto llega por `message.delta` a la sesión enfocada y va a `partial`. Es
volátil: se puede perder, y no se guarda en ningún sitio como autoridad.

```text
runs.start → run.started → message.delta* → message.completed → run.completed
                              (parcial)        (el bloque entero: entra en `messages`
                                                y `partial` se vacía, en el mismo paso)
```

Con todos los fragmentos, con algunos o con ninguno, la conversación acaba igual. Un bloque
se cierra cuando empieza una tool, cuando se entrega steering al modelo y al terminar el turno.

**Qué no es la conversación.** No es el historial del agente (ese se comprime y lleva los
resultados de las tools) ni la traza. No lleva el razonamiento del modelo, lo que dicen los
subagentes, la salida de las tools ni el texto de un mensaje de steering. De una tool se ve su
nombre, su estado —`pending` y `running` como **«Active»**, nunca «Executing»— y el resumen de
la llamada que da el anfitrión, ya redactado.

**Markdown.** Las respuestas se pintan como elementos de React, nunca como HTML: lo que el
modelo escriba como etiqueta se ve como texto. Los enlaces no navegan —el webview no abre
nada—: se ve su texto y, si es una dirección web, la dirección al lado.

**Desplazamiento.** Quien está al final sigue el texto; quien ha subido a leer no se mueve, y
aparece «↓ New output».

### 12.3 El campo de escritura: preguntar no es redirigir

Hace **una de dos cosas**, y dice cuál:

| Estado de la sesión | El campo | Envía |
|---|---|---|
| Parada (`idle`), alojada en el daemon | *Ask Stratum…* · **Send** | `runs.start`: un run nuevo |
| Con un run: `running`, `waiting_approval`, `waiting_input` | *Steer current run…* · **Steer**, con el aviso «Steering the current run. This does not start a new message.» | `runs.steer` |
| Con un run en `paused` | Lo mismo, y «gets it when you resume» | `runs.steer` (no reanuda) |
| Parada, de una terminal (`peer`) | Deshabilitado: «lives in a terminal» | — |
| Sin conexión, anfitrión desconectado, sin `control` | Deshabilitado, con el motivo | — |

- **Un run a la vez por sesión.** Nunca se abre un segundo run ni se encola un mensaje «para
  después». Si aun así llega un `runs.start` con un run en curso (dos ventanas, una carrera),
  el daemon contesta `BUSY`, Dot lo dice y el texto se queda en el campo.
- Lo escrito es un **borrador de la interfaz**, uno por sesión, en memoria: no sale de Dot
  hasta enviarlo, no se guarda entre arranques y no se borra si el envío falla.
- Un mensaje que no cabe en el protocolo (`LIMITS.inputChars`, 200 000 caracteres) no se
  envía **ni se recorta**: «Message too long».
- *Pause* y *Cancel* siguen siendo los de M6, junto al chat. Pausar no es «detener la
  generación»: es la pausa cooperativa de M5.

### 12.4 Sin actualización optimista

```text
Send → runs.start → «Sending…»          (aviso local: el mensaje NO se añade a la conversación)
     → run.started → el mensaje aparece, porque lo trae la foto / el reductor del contrato
```

Ni `run.status = running` a mano, ni un mensaje pintado antes de tiempo, ni una sesión en la
lista antes de que el daemon la publique. «Sending…» se **deriva** de la foto: desaparece en
cuanto enseña un run que no es el de antes (o a los 30 s).

### 12.5 Resultado desconocido

```text
runs.start enviado → la conexión cae antes de la respuesta
```

Dot **no reintenta**. Dice «Result unknown… check the conversation before sending it again»,
deja el texto en el campo y pide una foto: si el run existe, aparece en la conversación; si
no, no. Lo mismo con `sessions.open`: si la sesión se creó, aparece en la lista. Cada
`runs.start` y `sessions.open` lleva un `operationId` propio que pone el lado nativo, pero Dot
no lo usa para reenviar nada: queda reservado.

### 12.6 Reconexión, cerrar Dot y reiniciar el daemon

| Qué pasa | Qué se ve |
|---|---|
| La conexión cae y vuelve | Lo último conocido, atenuado y sin poder escribir → foto nueva → la conversación entera, sin duplicados |
| Se cambia de sesión mientras otra escribe | La que se deja pierde el texto en vivo; al volver, su foto y sus `message.completed` traen lo que faltó |
| **Se cierra Dot** (también a mitad de un run) | Nada: Dot no cierra sesiones ni cancela runs. La sesión y su run siguen en el daemon |
| **Se abre Dot otra vez**, con el mismo daemon | La sesión está en la lista y su conversación se reconstruye entera desde su foto |
| **El daemon se reinicia** (o muere) | *Desde M11* sus sesiones **vuelven** con el daemon nuevo: la misma sesión, con su conversación, parada (lo que estaba en marcha queda `interrupted`), y se le puede escribir otra vez (`docs/protocol.md` §19.4). Mientras no hay daemon, Dot no envía nada. Las de terminal vuelven cuando su proceso se registra otra vez |

La diferencia entre las dos últimas filas: **cerrar Dot no es cerrar la sesión, y desde M11
tampoco lo es que el daemon muera**: sus sesiones se guardan y vuelven. Solo `sessions.close`
acaba una sesión del daemon. (Hasta M10 una sesión del daemon vivía lo que vivía el daemon; los
smokes `smoke:real` y `smoke:chat` comprueban ahora la garantía nueva.)

### 12.7 Aprobaciones, preguntas y planes en el chat

Lo pendiente de una sesión sale en su conversación («Waiting for you») **y se resuelve ahí**, con
las mismas tarjetas del centro de aprobaciones (§13.4); *All requests* lleva al centro. Con los
aprobadores bloqueados, ahí mismo está *Unlock approvals*. Lo que eso supone para
un chat abierto desde Dot es la política de M4, sin relajar:

- Si el daemon **no** acredita aprobadores (no hay `approver.json`), no hay a quién preguntar:
  lo destructivo se **deniega** sin preguntar, las preguntas del agente se contestan con
  supuestos y un plan no se aprueba, como `stratum run` sin terminal. Dot lo dice y no ofrece
  resolverlo.
- Si los acredita, la solicitud queda pendiente —el run pasa a `waiting_approval` o
  `waiting_input`, y el campo sigue siendo de steering— hasta que alguien la resuelve (Dot,
  `stratum approvals`) o caduca (`daemon.approvalTimeoutMinutes`).

Responder no es escribir: una pregunta se contesta con `questions.answer` y un plan con
`plans.decide`, nunca con un mensaje nuevo (`runs.start`) ni con steering (`runs.steer`).

### 12.8 Limitaciones del chat

- **Sin persistencia entre reinicios del daemon** (§12.6) y sin historial de sesiones guardadas.
- **El texto del steering no aparece en la conversación**: el protocolo no lo transporta
  (`steering.queued` lleva su tamaño, no su texto). Dot dice «Steering queued» y lo ocurrido
  queda en Activity.
- **El mensaje del usuario se ve recortado a 2 000 caracteres** (lo que lleva `run.input`),
  con una nota que lo dice. El agente lo recibió entero.
- **Las tools de un subagente y lo que dice** no están en la conversación (sí en Activity).
- **Una sesión de terminal** enseña su conversación desde que se publicó en el daemon, no lo
  que tuviera de antes (`chat --resume`).
- **Sin cambiar de modelo o de perfil** en una sesión viva, **sin cerrar** una sesión desde
  Dot y **sin elegir carpeta con un diálogo**: el directorio se escribe.
- **La tool `question` se ve como *Interrupted*** en la conversación aunque se contestara: es
  una tool de control que el loop intercepta y el protocolo no publica cómo acabó (deuda del
  protocolo). La respuesta se ve en lo que dice después el asistente, y en *Recently resolved*.
- Una tool descartada por steering se ve como *Failed* y `tool.started` no es «ejecutándose»
  (deuda del protocolo, §9).
- **Tablas e imágenes** de markdown se quedan en texto.
- **«Default (modelo)» es el de la configuración global** del daemon (`models.list`). Si el
  directorio elegido tiene su propio `.stratumrc.json`, la sesión usa el de ese proyecto, que
  puede ser otro: lo que vale es lo que enseña la cabecera de la sesión una vez abierta.
- **Sin directorio, la sesión trabaja en el *home*** del usuario del daemon: su `.stratum/`
  «de proyecto» (planes, subagentes, guías) es entonces el global. Para trabajar sobre un
  proyecto hay que escribir su directorio.
- **Una tool que quedó abierta en un turno fallido o cancelado** se ve como *Interrupted*: el
  protocolo no publica cómo acabó.
- **En una sesión de terminal, `/clear` y `/sessions resume` no vacían la conversación
  publicada**: Dot sigue enseñando la anterior hasta que esa sesión se cierre.
- **Dot no puede cerrar sesiones**, así que los chats abiertos cuentan para
  `daemon.maxSessions` (16) hasta que el daemon se pare (`stratum daemon stop`).
- Por encima de 64 sesiones vivas, una recién abierta puede no seguirse (§9, deuda menor).

## 13. Aprobaciones, preguntas y planes (M8)

```text
webview (React)       UI no confiable: pide QUÉ resolver, nunca con qué autoridad
   │  dot_approve · dot_deny · dot_answer_questions · dot_decide_plan
   ▼
ApproverBroker (Rust) frontera de autoridad: su propia conexión, rol approver
   │  approvals.resolve · questions.answer · plans.decide   (siempre con sessionId)
   ▼
stratumd              árbitro (ApprovalCenter): la primera respuesta válida gana
   ▼
SessionHost           runtime: ejecuta, o no
```

Dot resuelve aprobaciones, preguntas y planes de **cualquier sesión visible** —las del daemon y
las de una terminal— por el Stratum Protocol existente (`docs/protocol.md` §15). Lo que M8
añade es dónde vive la autoridad de hacerlo.

### 13.1 Dos conexiones

| | Conexión principal | Conexión de aprobador |
|---|---|---|
| Quién | `link.rs` (M6/M7) | `approver.rs` (`ApproverBroker`) |
| Rol que pide | `operator` | `approver` (ni `operator` ni `host`) |
| Capacidades | `observe` + `control` | `observe` + `approve` — y solo se da por buena si el daemon **concedió** `approve` |
| Métodos | `MainMethod` | `ApproverMethod`: saludar y resolver |
| Cuándo existe | Siempre que hay daemon; reconecta sola | **Bajo demanda**: desde que la persona desbloquea hasta que bloquea, caduca, cae o se cierra Dot. **Nunca reconecta sola** |
| Si cae | Dot reconecta y pide fotos | Queda bloqueada (`connection-lost`). La principal sigue: se observa y se controla, solo no se resuelve |

Cada resolución lleva la **sesión** de la solicitud (`sessionId`, campo opcional del contrato
desde M8): el daemon rechaza con `NOT_FOUND` un id correcto con la sesión equivocada, sin
resolver nada ni decir cómo acabó (`docs/protocol.md` §15.2).

### 13.2 La clave no pasa por el webview

Tauri v2 no tiene un diálogo nativo con campo de texto, y un `<input type=password>` en la
ventana principal pondría la clave en el mismo JS que pinta lo que escribe un modelo. Se
descartó también el prompt de credenciales del sistema (`CredUIPromptForWindowsCredentials`):
solo existe en Windows y no se puede conducir en un E2E. La clave se teclea en **otra ventana**:

```text
Unlock approvals ──► dot_approver_unlock ──► ventana «unlock» (otra ventana, otro webview)
                                               │ página propia y estática (src-tauri/unlock/)
                                               │ origen propio: dot-unlock (no el de la principal)
                                               │ sin IPC: no está en ninguna capacidad
                                               ▼
                         POST dot-unlock://localhost/submit  (cuerpo: la clave)
                                               │ solo si viene de la ventana «unlock» (lo dice Tauri)
                                               │ y con el nonce de la página servida
                                               ▼
                         ApproverSecret ──► core.hello de la conexión de aprobador ──► se borra
```

- **Otro origen.** La página se sirve por un esquema propio (`dot-unlock`), así que no comparte
  almacenamiento, *service workers* ni nada con la ventana principal, y su CSP es la suya
  (`default-src 'none'`, script y estilo propios, `connect-src 'self'`, `frame-ancestors 'none'`).
- **Sin IPC.** No invoca ningún comando: entrega la clave con un `POST` a su propio origen, que
  atiende `unlock.rs`. Una petición de otra ventana —la principal incluida— se rechaza.
- **En Rust**, la clave es un `ApproverSecret`: sin `Clone`, `Debug`, `Display` ni `Serialize`;
  se borra (`zeroize`) al soltarse, también si no valía. Se escribe **una vez**, en el
  `core.hello`, en un búfer reservado de una vez que también se borra, y se olvida. Desde ahí
  la autoridad es la **conexión acreditada**, no la clave: no se guarda para reconectar. Lo que
  **no** se borra son las copias que hacen otros: el motor del webview de la ventana de
  desbloqueo, Tauri al pasar el cuerpo de la petición y la pila de E/S del propio proceso (en
  Windows, `mio` copia lo que se escribe en el pipe a un búfer suyo que reutiliza sin ponerlo
  a cero). Las lee quien puede leer la memoria de Dot: el mismo usuario (§13.8).
- **Nunca** va a `localStorage`, a una configuración, a `endpoint.json`, a un log, a `argv`, al
  entorno de un proceso, a un `DotEvent` ni a un error. Los errores de desbloqueo son genéricos:
  «Could not unlock approval authority.».
- El campo de la ventana de desbloqueo se vacía al enviar; la ventana se cierra al desbloquear.
  Cerrarla o cancelar a mitad de la comprobación **no** deja nada desbloqueado. El nonce de la
  página sale del generador del sistema (`getrandom`); sin él, la ventana no se abre.

**La frase de confirmación no es la clave.** Una aprobación con `confirmPhrase` exige teclear esa
frase, que viaja en el DTO de la solicitud. Desde M9 se teclea en la **ventana de confirmación
nativa** (§14.1), no en la tarjeta: el webview ya no la envía, y Dot no la rellena.

### 13.3 Estados del broker y ciclo de vida

Lo único que el webview sabe de la autoridad (`ApproverStatus`, sin datos):

| Estado | Significa | Cómo se sale |
|---|---|---|
| `unavailable` | Sin daemon (`not-connected`) o el daemon no acredita aprobadores (`no-approver-key`: no hay `approver.json`). Dot lo dice con cómo configurarlo (`stratum approvals set-key` y reiniciar el daemon). **Dot nunca crea una clave** | Cuando la conexión principal lo diga |
| `locked` | Hay a quién acreditarse, pero Dot no lo está. `reason`: `initial`, `manual`, `expired`, `connection-lost`, `daemon-changed` | *Unlock approvals* |
| `unlocking` | Comprobando la clave con el daemon (scrypt, en su cola) | Solo |
| `ready` | Acreditado hasta `expiresAt` | *Lock approvals*, caducar, perder la conexión, cerrar Dot |
| `error` | El último intento falló (mensaje genérico) | *Try again* |

- **Plazo**: 10 minutos desde el desbloqueo, fijos (`ApproverTimings::unlocked_for`), contados
  con el reloj monotónico **y** con el de pared —el monotónico no avanza con el equipo
  suspendido—; vencido, se cierra la conexión y no sale ninguna resolución más. *Lock approvals* lo hace a mano. Lo pendiente sigue pendiente: solo
  desaparece la capacidad de resolverlo desde Dot.
- **Cerrar Dot** suelta la autoridad y cierra la conexión de aprobador; el daemon, las sesiones,
  los runs y lo pendiente siguen. **Al abrir Dot otra vez, el broker está bloqueado**: el
  desbloqueo no se persiste.
- **Un daemon nuevo** exige desbloquear otra vez: la conexión con el anterior muere con él, y
  antes de cada resolución el broker comprueba que el daemon del endpoint es el mismo al que
  se acreditó (si no, `daemon-changed`).
- **Freno**: el del daemon (M4: un intento por conexión, comprobaciones de una en una, el fallo
  con retraso). Dot respeta esa semántica —cada intento es una conexión nueva, la rechazada se
  cierra— y añade una espera de 2 s tras un fallo, sin bucles.

### 13.4 El centro de aprobaciones

*Approvals N* en la cabecera (y `Ctrl/Cmd+Shift+A`) abre una pantalla con tres secciones
—**Approvals**, **Questions**, **Plans**— y una barra con el estado de la autoridad.

- **La fuente de verdad es la foto de cada sesión** (y sus eventos, con el reductor del
  contrato). Dot no guarda una lista propia de lo pendiente: aparece y desaparece con la foto.
  La suscripción `overview` sigue sirviendo solo para saber qué sesiones hay. Ni sondeo, ni
  endpoint nuevo.
- **Todas las sesiones**, cada solicitud con la suya: título, perfil, modelo, anfitrión
  (`daemon` o `cli (peer)`), directorio y run. Orden determinista: lo más antiguo primero.
- **Una aprobación** enseña tool, acción (la `description` ya redactada por el anfitrión, nunca
  los argumentos), target, entorno, motivo, si es forzada, si pide frase, cuándo se pidió y
  cuándo caduca («Expires in 4m 12s (then denied)»: `expiresAt` lo pone el anfitrión y solo se
  enseña; ninguna decisión depende del reloj local). Las forzadas y las de frase se distinguen
  con una etiqueta de texto y un borde, no solo por el color.
- **Botones**: *Deny* primero; *Allow for this session* y *Approve* al final, separados.
  *Allow for this session* (`allow-all`) solo aparece cuando la regla del contrato lo admite
  (`checkApprovalResolution`: ni forzada ni con frase) y dice que es **solo esa sesión** y que
  no cambia ninguna configuración. Con frase, la tarjeta dice cuál; se teclea en la ventana de
  confirmación (M9).
- **Foco y teclado**: al abrir el centro el foco va al título, y desde el chat (*All requests*) a la
  tarjeta. En el chat, una tarjeta que aparece no mueve el foco; nunca a un botón de aprobar. Enter en un campo de la tarjeta no envía nada. Esc
  suelta el campo y, otra vez, cierra el centro: **Esc nunca deniega**. No hay atajo para
  aprobar.
- **Preguntas**: una opción por pregunta, texto propio si la pregunta lo admite (`allowCustom`,
  o sin opciones), varias preguntas por tanda y *Skip questions* (omitir siempre vale). Lo que
  se envía se canoniza con `checkQuestionAnswers`, la regla del contrato, no con una propia.
- **Planes**: resumen y pasos, *Reject plan* / *Approve plan*. Se aprueba **el propuesto**: no
  hay editor (el contrato admite un plan editado; queda para después).
- **Una sola implementación**: `InteractionCard` (y `app/resolve.ts` detrás), en el centro y, con
  `inChat`, dentro de la conversación (`PendingCards`). En el chat se pliegan en *Details* la
  sesión, el directorio, el run y las concesiones («para la sesión», «durante un rato»); la tool,
  la acción, el target, el entorno, el motivo, las etiquetas de forzada o con frase y la caducidad
  se ven siempre. Todo lo demás es igual: *Deny* primero, sin optimismo y lo sensible confirmado
  en la ventana nativa. *Activity* solo enseña lo pendiente y lleva al centro (`PendingSummary`).
- **Recently resolved**: cómo acabó lo que Dot vio resolverse, de sus eventos `*.resolved`
  (con `resolvedBy`: *from Stratum Dot*, *in its terminal*, *nobody answered in time*…). Es
  memoria de la interfaz: no se guarda y no sobrevive a una recarga.

### 13.5 Resolver: sin optimismo, sin reintentos

```text
Approve → dot_approve → confirmación nativa (M9, §14.1) → broker → approvals.resolve
        → «Approve: sent. Waiting for the session…»
        → el anfitrión publica approval.resolved → la tarjeta desaparece (lo dice la foto)
```

| Respuesta | Qué se ve | Qué se hace |
|---|---|---|
| Aceptada | «sent. Waiting for the session to confirm…», sin botones | Nada: el estado llega por eventos. **Nunca** se marca *Approved* a mano |
| `ALREADY_RESOLVED` | «Already resolved elsewhere» | Foto nueva: converge sola |
| `NOT_FOUND` | «This request no longer exists for this session» | Foto nueva |
| `INVALID_PARAMS` | Con frase: «The confirmation phrase does not match. Nothing was approved.» | Sigue pendiente; se puede volver a intentar a mano |
| `not-confirmed` (M9) | `cancelled`: nada (no es un error). El resto, su motivo («resolved elsewhere before you confirmed»…) | No salió nada. Con `resolved-elsewhere`, foto nueva |
| `UNAVAILABLE` (`host-unavailable`) | Solo se puede resolver en su terminal | — |
| Sin respuesta (`unknown`) | «Result unknown… It was not sent again» | Foto nueva. **No se reenvía** |
| No salió (`not-sent`) | El motivo (p. ej. bloqueado) | — |

**Gana la primera respuesta válida** —la terminal, otro Dot, `stratum approvals` o el plazo—, y
lo decide el anfitrión (`PendingInteractions.settle`). Una solicitud que caduca o se cancela
mientras se mira desaparece con su motivo y sin botones. Una sesión sin anfitrión
(`detached`, o `resolvable: 'origin'`) se ve, pero solo se puede resolver en su terminal.

### 13.6 Pausa y steering

M8 no cambia la semántica de M5:

- **Aprobar no reanuda.** Si el run está en pausa, la tarjeta lo dice («Resolving this does not
  resume it») y, tras aprobar, *Recently resolved* dice «Approved. The run remains paused:
  resume it to continue.» —solo para ese run—, con *Open session*. Dot no pide `resume` por su
  cuenta.
- Si durante esa pausa llega steering, lo aprobado se **descarta** al reanudar (M5); la
  aprobación sigue constando como resuelta.

### 13.7 Bandeja y atención

- La bandeja enseña *Waiting for you: 2 approvals · 1 question* y *Open Approval Center*, que
  abre la ventana en el centro. **Desde la bandeja no se aprueba nada.**
- Si aparece algo nuevo con la ventana sin foco, se pide atención al sistema (parpadeo en la
  barra de tareas): no se roba el foco ni se abre nada.
- El contador lo pasa el webview (`dot_set_attention`): es solo lo que se pinta, no da ni quita
  nada.
- Sin notificaciones del sistema en M8 (Q4). Si llegan, nunca serán un atajo para aprobar.

### 13.8 Modelo de amenaza y Q2

> M8 separates approval authority from the webview and from the normal operator connection.
> This prevents accidental credential exposure to frontend code, but does not yet provide strong
> isolation against arbitrary processes running as the same OS user.

Lo que **sí** se cierra:

- El webview principal —que pinta lo que escribe un modelo— **nunca tiene la clave**: ni la
  recibe, ni la puede pedir, ni puede leer la ventana donde se teclea (otro origen, otro
  webview, sin IPC).
- La conexión normal de Dot no puede aprobar, y la de aprobador no puede conducir runs ni
  observar más allá de su saludo.
- Lo que tiene un comando del agente (el token del canal) sigue sin bastar para aprobar (M4).

Lo que **no** se cierra, y no se afirma:

- **Un proceso del mismo usuario** sigue en el mismo dominio de confianza: puede leer la memoria
  de Dot (o de su webview mientras la persona teclea), sustituir `approver.json` y reiniciar el
  daemon, o manipular la interfaz con las APIs de accesibilidad o de entrada del sistema.
- ~~Mientras está desbloqueado, quien controle el webview principal puede pedir resoluciones de
  lo pendiente.~~ **Cerrado en M9** (§14.1): pedir ya no basta; cada resolución sensible exige
  una confirmación en una ventana nativa que el webview no controla, con lo que dice el daemon.
  Lo negativo (denegar, omitir, rechazar) sigue directo, a propósito.
- En la ventana de desbloqueo la clave es, durante un momento, una cadena de JavaScript, que no
  se puede borrar; y lo que copie el motor del webview o el sistema queda fuera del alcance de
  Dot.

### 13.9 Preparado para la identidad del par

> **M9** implementa el lado de Dot (cliente) de lo que sigue: §14.3. El lado del daemon sigue sin
> poder leer las credenciales del par (Node no las expone).

El broker es el sitio donde entrará la comprobación del proceso al otro lado del pipe; M8 no la
implementa (es endurecimiento, M9 o después):

- **Windows**: `GetNamedPipeServerProcessId` en `transport.rs`, tras conectar, para comprobar que
  el servidor es el `pid` del endpoint; y, del lado del daemon, `GetNamedPipeClientProcessId` y
  el token del proceso cliente (Node no lo expone: necesitaría un addon nativo).
- **Linux**: `SO_PEERCRED` del unix socket (pid, uid, gid del par), en los dos extremos.
- Firma de código del ejecutable del par y credenciales del sistema (Windows Hello, polkit) como
  alternativa a una clave tecleada.

### 13.10 Tests

`crates/dot-link/tests/approver.rs` (el broker contra el daemon de pruebas), `secret.rs` y
`approver.rs` (unidad), `src-tauri/src/unlock.rs` (la página no trae nada de fuera ni toca
almacenamiento o IPC), `src/app/HumanInput.test.tsx` (la interfaz), `tests/architecture.test.ts`
(las fronteras, sobre el código; el E2E las comprueba además en ejecución: un `POST` de la
ventana principal al esquema de desbloqueo no entrega nada, y desde la ventana de desbloqueo
ningún comando `dot_*` se atiende), `scripts/smoke-approvals.mjs` y `scripts/smoke-terminal.mjs`
(un `stratumd` real y una terminal real) y `e2e/approvals.e2e.mjs` (la ventana: New chat →
operación protegida → centro → desbloquear en su ventana, con una clave mala y la buena →
Approve → la tool termina → el asistente responde; pausa, pregunta, plan, bloquear, cerrar y
reabrir Dot con algo pendiente; la clave en ningún fichero ni en la ventana principal). En el
contrato: `daemon/approvals.test.ts` (id correcto con la sesión equivocada).

### 13.11 Limitaciones

- (M8) La comprobación del proceso par no existía, y desbloqueado el webview podía pedir
  resoluciones: ambas cosas se tratan en M9 (§14). Lo que queda, en §14.9.
- El plazo del desbloqueo es fijo (10 min) y no se renueva con el uso.
- Sin notificaciones del sistema; sin editar planes; *Recently resolved* no sobrevive a una
  recarga.
- La tool `question` se ve como *Interrupted* en la conversación (deuda del protocolo, §12.8).
- La ventana de desbloqueo está comprobada en Windows (WebView2); en Linux (WebKitGTK) compila
  en CI pero falta probarla en un escritorio real, como la bandeja (Q4).
- El E2E de la ventana sigue siendo local (tauri-driver), como en M6/M7.

## 14. Endurecimiento (M9)

M9 no añade capacidades de producto ni cambia la arquitectura: cierra lo que M8 dejó dicho como
abierto (§13.8, §13.9, §13.11) hasta donde se puede sin un addon nativo en el daemon, y dice con
precisión lo que sigue abierto. Lo que se puede afirmar al terminarlo:

> Un webview comprometido ya no puede usar por sí solo una autoridad de aprobación previamente
> desbloqueada para ejecutar una resolución sensible; las conexiones privilegiadas y el IPC tienen
> controles de identidad y de ciclo de vida más fuertes, las colas críticas están acotadas y las
> garantías reales de Q2 están documentadas y probadas (§14.3).

### 14.1 Confirmación nativa: pedir no es resolver

```text
webview (React)          pide QUÉ resolver: dot_approve(sessionId, approvalId, forSession)
   │
   ▼
commands.rs              lo negativo, directo · lo sensible, a la puerta de confirmación
   │
   ▼
ConfirmGate::request     broker `ready` (y su época) · lee DEL DAEMON la solicitud y su sesión
   │                     (approvals.list + sessions.get, por la conexión principal)
   ▼
ventana «confirm-N»      otra ventana, otro origen (dot-confirm), sin IPC, página propia
   │                     enseña lo que dijo el daemon · la persona lee y pulsa (o teclea la frase)
   ▼
ConfirmGate::confirm     su ventana y su nonce · ya armada · misma época · sigue pendiente
   │
   ▼
ConfirmedAction ──► broker.resolve_confirmed ──► stratumd (árbitro) ──► anfitrión
```

**Qué es sensible.** `ApproverAction::needs_confirmation`: aprobar, *Allow for this session*
(`allow-all`), enviar respuestas a preguntas y aprobar un plan. Lo que da permiso o dirige al
agente.

**Qué no, y por qué (decisión).** Denegar, omitir las preguntas y rechazar el plan van
**directos**, sin confirmación. Es exactamente lo que hace el runtime cuando nadie contesta (el
plazo, cancelar el turno, `cancelAll`): un webview comprometido que deniega todo puede estorbar,
pero no consigue que se ejecute nada. Pedir confirmación también para lo negativo duplicaría las
ventanas y enseñaría a confirmar sin leer, que es justo lo que la confirmación quiere evitar.

**El tipo lo impone.** El broker solo envía lo sensible si recibe una `ConfirmedAction`, y una
`ConfirmedAction` no se puede construir fuera de `dot-link` (campos privados, constructor
`pub(crate)`; dos doc-tests `compile_fail` lo fijan). La única que la crea es
`ConfirmGate::confirm`, y en el shell solo la llama la página de confirmación (`confirm.rs`, lo
fija el test de arquitectura). `ApproverHandle::resolve` rechaza lo sensible sin encolarlo
(`not-confirmed`, `reason: native-confirmation-required`), y el broker lo vuelve a comprobar.

**Lo que se enseña sale del daemon.** El webview solo da ids. La ventana enseña acción, tool,
descripción (la ya redactada por el anfitrión), target, entorno, motivo, si es forzada, la frase
si la pide, sesión (título, perfil, modelo, anfitrión), directorio y run, leídos con
`approvals.list` y `sessions.get`; si el id no está pendiente **en esa sesión**, ni se abre
(`NOT_FOUND`). Las respuestas a preguntas son lo único que viene del webview, y **no** se
enseñan tal cual: el lado nativo las pone en su forma canónica con la regla del contrato
(`checkQuestionAnswers`: una por pregunta, el texto de la pregunta del daemon, y si se eligió una
opción, **su etiqueta del daemon**), y eso mismo es lo que se envía. Un webview que dijera
«Conservarla» eligiendo la opción `drop` enseñaría «Borrar la tabla…»: lo que se envía. Nada se pinta como HTML: la
página construye el DOM con `textContent`. Ni la clave, ni el token, ni nada derivado viajan a
la ventana.

**La frase de una confirmación con nombre se teclea en la ventana nativa**, no en la tarjeta:
el webview ya no la tiene ni la envía (`dot_approve` no tiene parámetro `phrase`). La puerta la
compara exacta antes de nada; si no coincide, la ventana sigue abierta y no sale nada.

**Nunca se confirma sola.** La ventana abre con el foco en *Cancel*; Enter no confirma; el botón
se habilita solo con la ventana enfocada y tras `arm_delay` (800 ms) desde que se sirvió la
página —un doble clic o un clic que iba a otra ventana no aprueba— y la puerta vuelve a exigirlo
del lado nativo. Una confirmación a la vez: con una abierta, otra petición se rechaza
(`not-sent`) en vez de sustituir la ventana bajo el cursor; tras cancelar, 1 s antes de poder
abrir otra (sin bucles de ventanas).

**Cuándo deja de valer** (`CancelReason`, en `CommandError.reason` con `kind: not-confirmed`):

| Motivo | Qué lo dispara |
|---|---|
| `cancelled` | *Cancel*, Esc o cerrar la ventana |
| `expired` | 2 min sin confirmar (`ConfirmTimings::ttl`) |
| `locked` | El broker deja de estar `ready` (bloqueo, plazo, conexión perdida), o la confirmación es de **otro desbloqueo** (época) |
| `daemon-changed` | El endpoint ya no es el del daemon al que se acreditó el broker |
| `disconnected` | Se pierde la conexión principal, o el daemon no contesta al volver a comprobar |
| `resolved-elsewhere` | Llega su `*.resolved` (la terminal, otro cliente, el plazo), una foto ya no la trae, o al confirmar el daemon dice que no está pendiente |
| `session-gone` | Su sesión deja de estar en la lista, o llega `session.closed` |
| `closing` | Dot se cierra |

Caducada, **no se envía nada**. Confirmada, el broker comprueba otra vez la época y el daemon
antes de escribir, y sin respuesta el resultado es `unknown` y **no se reenvía** (M8). Si otro
llega antes entre la confirmación y la escritura, el árbitro contesta `ALREADY_RESOLVED`.

En la interfaz: mientras la ventana está abierta, la tarjeta dice «Approve: confirm it in the
Stratum Dot confirmation window…»; cancelar no es un error (la tarjeta vuelve a estar como
antes); `resolved-elsewhere` pide una foto. `dot-probe` tiene la misma puerta, con stdout como
«ventana» y `confirm`/`dismiss` por stdin (solo pruebas).

### 14.2 `ApproverBroker` y enlace endurecidos

- **Colas acotadas.** Fuera los `unbounded_channel`: el broker tiene una cola de 16 órdenes con
  respuesta y el enlace una de 64; llenas, la siguiente se rechaza en el acto (`not-sent`, «Too
  many requests at once») en vez de crecer. Lo que **no puede perderse** —bloquear, cerrar Dot,
  lo que dice la conexión principal, `attach`, reintentar, el foco— no ocupa cola: se anota y se
  coalesce, así que una avalancha no deja sin bloquear ni sin cerrar. En vuelo, como mucho 8
  resoluciones y 32 órdenes/llamadas; por encima, `not-sent`. La entrada del socket ya iba por
  canales acotados (64/256 líneas).
- **Época.** Cada desbloqueo tiene la suya; una confirmación vale para la época en que se pidió.
  Bloquear y desbloquear entre medias invalida lo confirmado (`authority-changed`).
- **El daemon, vigilado.** Desbloqueado, el broker comprueba cada 2 s que el endpoint sigue
  siendo el del arranque al que se acreditó: un endpoint sustituido o reiniciado bloquea
  (`daemon-changed`) aunque nadie esté resolviendo. Antes de cada resolución, además.
- **La clave solo va al daemon del endpoint** (§14.3): si el sistema no confirma usuario y pid,
  no se envía.
- Sin cambios en lo que M8 ya garantizaba: sin reconexión con autoridad, sin reintentos de una
  mutación con resultado desconocido, TTL de 10 min con los dos relojes, *Lock* inmediato,
  conexiones separadas `operator`/`approver` y `MainMethod`/`ApproverMethod` cerrados.

### 14.3 Identidad del par: lo que hay de Q2

Tres cosas distintas, que no hay que mezclar.

**Qué protege M9**

- La autoridad desbloqueada **no** la puede usar el webview por sí solo: cada resolución sensible
  exige una confirmación en una superficie que el webview no puede leer, escribir, enfocar ni
  enviar (§14.1, §14.5).
- Antes de enviar el token —y, por la conexión de aprobador, la clave— Dot pregunta al sistema
  **quién atiende el canal** y se niega si no es el proceso que publicó el endpoint o si es otro
  usuario. Un proceso que se adelante a crear el canal, o que conteste en un endpoint rancio, no
  recibe credenciales.
- El endpoint se lee sin seguir enlaces y, en POSIX, solo si es de este usuario y nadie más puede
  escribir en él ni en su carpeta; el daemon solo publica en una carpeta privada y deja su socket
  en `0600` (§14.4).

**Qué verifica el sistema operativo**

| | Lado de Dot (cliente, Rust: `peer.rs`) | Lado del daemon (Node: `peer-identity.ts`) |
|---|---|---|
| Linux / macOS | `SO_PEERCRED` / `LOCAL_PEERCRED`: uid del que escucha = el de Dot, y su pid = el del endpoint | El núcleo solo deja conectar a quien puede escribir en el socket (`0600` en carpeta `0700`): **este usuario o root**. No sabe qué proceso es |
| Windows | `GetNamedPipeServerProcessId` = pid del endpoint, y el SID de usuario del token de ese proceso = el de Dot | **Nada**: el pipe tiene la DACL por defecto (Node no permite otra). La barrera es el token, que vive en el perfil del usuario |
| Si el sistema no lo dice | Conexión principal: se registra y sigue (solo observar/conducir). Aprobador: **no se envía la clave** (falla cerrado) | — |

`client.kind` es lo que el cliente **declara** en `core.hello`: no es identidad y no da ni quita
capacidades (lo fijan los tests de arquitectura del daemon y de Dot).

**Qué sigue dentro del mismo dominio de confianza**

- **Cualquier proceso del mismo usuario.** Puede leer `endpoint.json` y conectarse como un cliente
  más; reescribir el endpoint con **su** pid y **su** canal (y entonces pasa la comprobación del
  par, porque es el mismo usuario y el pid publicado es el suyo); leer la memoria de Dot o de sus
  webviews mientras alguien teclea; sustituir `approver.json` y reiniciar el daemon; o manejar la
  ventana de confirmación con las APIs de accesibilidad o de entrada del sistema. M9 no lo
  impide y no lo afirma.
- **El daemon no sabe qué proceso hay al otro lado** en ninguna plataforma (Node no expone las
  credenciales del par). La abstracción `PeerVerification` está para que, si un día se puede, entre
  como otra variante sin tocar la autorización.
- **Root / administrador** queda por encima de todo esto.

El cierre de verdad sigue siendo el mismo de antes (PRD §22 Q2): credenciales del sistema
(Windows Hello, polkit) en vez de una clave tecleada, firma del ejecutable del par, o un addon
nativo en el daemon. Fuera de M9.

### 14.4 Endpoint e IPC

- **Dot lee el endpoint** abriéndolo sin seguir enlaces (`O_NOFOLLOW`; en Windows,
  `FILE_FLAG_OPEN_REPARSE_POINT` y se rechaza si es un enlace), y comprueba **lo abierto** —no la
  ruta: sin carrera entre comprobar y leer—: fichero regular, como mucho 64 KiB y, en POSIX, de
  este usuario y sin escritura para grupo u otros, en una carpeta de este usuario sin escritura
  para otros. Si no, `Invalid` con el motivo (sin rutas ni contenido) y no se conecta.
- **El daemon** (`private-dir.ts`): la carpeta no puede ser un enlace; en POSIX tiene que ser de
  este usuario y queda en `0700` —si sigue accesible a otros tras el `chmod`, no arranca—; el
  socket queda en `0600` tras escuchar y **antes** de publicar el endpoint; `endpoint.json` y
  `approver.json` en `0600`, escritos de forma atómica como en M2/M4. Si la ruta del socket no
  cabe en `sun_path`, va en una subcarpeta propia del temporal, creada también privada y quitada
  al apagar: nunca suelto en un directorio compartido. En Windows no se comprueba dueño ni ACL:
  hereda la del perfil.
- **Endpoint sustituido o reiniciado**: la conexión principal reconecta contra el nuevo (con su
  token, y verificando el par); la de aprobador **no** —se bloquea (`daemon-changed` o
  `connection-lost`) y hay que desbloquear otra vez—, y cualquier confirmación abierta cae.
- **Rancio**: lo resuelve el daemon al arrancar (M2: pid muerto o nadie escucha). Dot no toca el
  endpoint nunca (test de arquitectura). Sin TCP.

### 14.5 Frontera webview / nativo

- **Capacidades mínimas.** La ventana principal ya no tiene `core:default`: del núcleo de Tauri,
  solo `core:event:allow-listen` y `allow-unlisten`. Ni emitir eventos, ni listar o mover
  ventanas, ni webviews, menús, bandeja o rutas. El E2E lo comprueba en ejecución
  (`plugin:window|get_all_windows` → denegado).
- **Lista blanca cerrada** de `dot_*`, sin RPC genérico, igual que en M8. Las ventanas de
  desbloqueo y de confirmación no están en ninguna capacidad. `unlock` sigue sin IPC.
- **La ventana de confirmación** se atiende solo si la petición viene de **su** ventana (la
  etiqueta la da Tauri: `confirm-N`, una por confirmación, para que el cierre tardío de una no
  cancele la siguiente) y para la confirmación abierta (su nonce). Desde la principal, un `POST`
  a `dot-confirm` se rechaza.
- **Sin fugas.** Ni la frase, ni las respuestas, ni el plan, ni la descripción van a un log (solo
  qué y sobre qué id); los `DotEvent` siguen sin credenciales; los errores de desbloqueo siguen
  siendo genéricos; el lanzador del daemon no pasa nada más que `daemon start`, ni toca el
  entorno. Lo fijan tests de arquitectura (Dot y daemon), los de `dot-link` y los smokes, que
  barren ficheros, interfaz y logs.

### 14.6 Carreras cubiertas

| Escenario | Dónde se prueba |
|---|---|
| Aprobar solicitado → confirmación abierta → se resuelve en la terminal antes de confirmar | `tests/confirm.rs` (por evento y al volver a comprobar), `smoke:terminal` (terminal real) |
| Aprobar enviado → el daemon cae → `unknown`, no se reenvía | `tests/confirm.rs`, `tests/approver.rs` |
| El broker caduca o se bloquea con la confirmación abierta | `tests/confirm.rs` |
| Una confirmación de otro desbloqueo | `tests/confirm.rs` (`authority-changed`) |
| Dot se cierra durante la confirmación | `tests/confirm.rs` (`closing`); en la app, `RunEvent::Exit` |
| El daemon se reinicia o su endpoint se sustituye durante la confirmación | `tests/confirm.rs` |
| Pausa + aprobación + steering (M5) | `tests/confirm.rs`, `smoke:approvals` |
| Dos Dot sobre la misma solicitud: gana uno | `tests/confirm.rs`, `smoke:approvals` (dos `dot-probe` que confirman a la vez) |
| Id de otra sesión: nunca resuelve | `confirm.rs` (unidad), `tests/approver.rs`, `smoke:approvals` |
| Webview comprometido: invoca `dot_approve` por su cuenta | `tests/confirm.rs`, `e2e/approvals.e2e.mjs` (en la ventana real) |
| El canal lo atiende otro proceso | `tests/peer.rs` (token y clave no salen) |
| Avalancha de órdenes | `approver.rs` (unidad), `tests/peer.rs` |

### 14.7 Vista parcial

Dot sigue como mucho 64 sesiones a la vez (`MAX_FOLLOWED_SESSIONS`). Con más, `DotEvent::Sessions`
dice cuántas no sigue (`unfollowed`) y la lista lo enseña: «Partial view: N more live sessions
are not shown». Cuando una seguida termina, entra una de las que esperaban.

### 14.8 Tests

`crates/dot-link/tests/confirm.rs` (16, la confirmación contra el daemon de pruebas),
`tests/peer.rs` (identidad del par con otro proceso vivo, avalancha, vista parcial),
`tests/approver.rs` (adaptado: lo sensible pasa por la puerta), unidad en `confirm.rs`,
`peer.rs`, `discovery.rs` (enlace, permisos, tamaño) y `approver.rs` (cola llena, lo sensible no
se encola); `src-tauri/src/confirm.rs` (la página no trae nada de fuera ni pinta HTML; una
etiqueta por ventana); `tests/architecture.test.ts` (*M9 — pedir no es resolver*: un único
`broker.resolve` tras `needs_confirmation`, la `ConfirmedAction` solo la crea la puerta, solo la
página nativa confirma, capacidades mínimas, sin credenciales en argv/entorno/logs);
`src/app/HumanInput.test.tsx` y `App.test.tsx`; en la CLI, `daemon/private-dir.test.ts` y la
regla nueva de `daemon/architecture.test.ts`; `smoke:approvals` y `smoke:terminal` contra un
`stratumd` real; `e2e/approvals.e2e.mjs` con la ventana de confirmación real. CI (Windows y
Linux) corre además los tests del daemon, protocolo y cliente de la CLI.

### 14.9 Limitaciones de M9

- Q2 sigue abierta para procesos del mismo usuario (§14.3), y el daemon no verifica al cliente
  más allá de los permisos del socket (POSIX) o del token (Windows).
- La ventana de confirmación es un webview controlado por Rust, no un diálogo del sistema: el
  diálogo del sistema no tiene campo de texto (la frase) ni se puede probar en un E2E. Un proceso
  del mismo usuario puede manejarla con las APIs de entrada, como manejaría un diálogo.
- Probada en Windows (WebView2); en Linux (WebKitGTK) compila y sus tests nativos pasan en CI,
  pero falta probar la ventana en un escritorio real, como la bandeja (Q4).
- El E2E de la ventana sigue siendo local (tauri-driver).

## 15. Continuidad: una sesión que pasa de su terminal al daemon (M10)

Una sesión de `stratum chat` se puede traspasar viva a `stratumd` (`/detach` en la terminal,
`stratum detach <id>`, o `sessions.detach` desde un cliente): mismo id, misma conversación,
mismo contexto del agente (`docs/protocol.md` §18). **Dot no cambia**: ni código nativo, ni
`dot-link`, ni un estado propio.

- **Es la misma sesión.** El cambio llega como un `session.updated` con `host.kind: 'daemon'`
  en el `seq` siguiente, por la misma suscripción: la sesión **no desaparece ni reaparece** de
  la lista, la selección no se pierde y la conversación sigue donde estaba (sale de la foto y
  de `applySessionEvent`, como siempre).
- **El campo de escritura cambia solo**: `composerMode` pasaba a *off* («This session lives in a
  terminal») porque `host.kind` era `peer`; con `daemon`, pasa a *ask* (`runs.start`). La
  etiqueta del anfitrión pasa de `cli (peer)` a `daemon`.
- `detached` sigue significando **perder** al anfitrión (§9 de este documento y
  `docs/protocol.md` §14.3); un traspaso nunca pasa por ese estado.
- Dot no ofrece todavía un botón para traspasar (no es necesario para reflejarlo, y añadirlo
  pasa por la lista blanca de `dot_*` y `MainMethod`).

Tests: `src/protocol/apply.test.ts` (*M10*: el evento de cambio de anfitrión mantiene id,
conversación y run, y el campo pasa a preguntar) y `npm run smoke:detach` (`stratum chat` en un
terminal real + `dot-probe` contra un `stratumd` real: la sesión no sale de la lista durante el
traspaso, no hay `session.closed`/`session.opened`, la foto conserva la conversación y Dot le
escribe ya en el daemon con el contexto de la terminal; cerrar Dot no la toca).

## 16. Un enlace para dos clientes (M12)

Desde M12, Stratum Desktop es un cliente hermano de Dot (`docs/STRATUM_CLIENT_ARCHITECTURE.md` §8,
`docs/protocol.md` §20) y usa **el mismo** `dot-link`, con su propio perfil. Lo que cambia en el
crate, sin cambiar lo que hace Dot:

- **`ClientProfile`** (`link.rs`): `DOT` y `DESKTOP`, cerrados. Cada uno fija `core.hello.client`
  (`dot`/`stratum-dot`, `desktop`/`stratum-desktop`), qué sesiones se siguen y la **lista blanca**
  de métodos (`DOT_METHODS`, `DESKTOP_METHODS`). El perfil solo resta: lo que no está en su lista
  no sale (`invalid`, sin enviar nada); lo que sí, lo decide el daemon. Dot conserva exactamente su
  lista de M9 —ni cerrar ni reconfigurar sesiones—, y su test de arquitectura ahora lo comprueba
  sobre `DOT_METHODS` (antes, sobre que `wire.rs` no nombrara esos métodos: `MainMethod` es ahora
  la lista común y añade `sessions.history|context|memory|close|setModel`, que solo usa Desktop).
- **`FollowPolicy`**: `All` (Dot, como siempre) o `Focused` (Desktop: solo la sesión que se mira
  tiene suscripción `session`; la lista sale de la foto de conjunto, que con
  `forward_overview` se reenvía sin interpretar como `DotEvent::Overview`/`OverviewEvents`).
- `CliLauncher::from_env_var` (`STRATUM_DESKTOP_CLI` para Desktop; Dot sigue con
  `STRATUM_DOT_CLI`) y `Logger::to_file` (`desktop.log`).
- `dot-probe --client desktop` es el enlace de Desktop sin ventana: lo usa
  `stratum-desktop/scripts/smoke-clients.mjs`. `scripts/probe.mjs` acepta `client` y
  `autostart`.
- En el webview, `src/protocol/apply.ts` delega en `followSession`/`classifyEvent` del contrato
  (`stratum-cli/src/protocol/follow.ts`): la misma función que usa Desktop. Sus tests no cambian.

El nombre del crate se queda en `dot-link` (renombrarlo era ruido para el mismo código).

Tests: `cargo test -p dot-link` (añade `tests/desktop.rs`: perfil, seguimiento por foco, lo de
M11, cerrar, la lista blanca de Dot y una orden sin respuesta que no se repite) y todos los de Dot,
sin cambios de comportamiento (`npm run test:run`, `smoke:real`, `smoke:chat`, `smoke:detach`).

## 17. El asistente y su caja (M14)

Dirección en `docs/PRD_STRATUM_DOT.md` §23. Dot es la casa del asistente: el agente embebido
`companion` (`docs/protocol.md` §22), con su memoria y un ordenador propio, la caja
(`docs/protocol.md` §21). Sigue siendo un cliente: el asistente corre en `stratumd`, y la caja la
gobierna el daemon.

- **Vista *Asistente*** (secciones *Chat*, *Today*, *Memory* y *System*; `src/screens/Assistant.tsx`). Al
  abrirse pide `sessions.open { agent: 'companion' }` **sin directorio**: el daemon devuelve la
  sesión del asistente si ya existe (también tras un reinicio) o crea una en el suyo. El id se
  guarda solo en memoria (`uiStore.companionId`); la conversación se pinta con el mismo detalle de
  sesión que la cabina, a partir de su foto. Si la sesión desaparece (se cerró en otro sitio), abrir
  otra es un botón, nunca automático. El asistente es además una sesión más de la cabina.
- **Panel de la caja**: estado (`unavailable`, `absent`, `stopped`, `running`), runtime, imagen,
  red y carpeta compartida (`/exchange`), tal como los contesta el daemon; *Start box*, *Stop box* y
  *Recreate box* cuando quedó desfasada. Lo que se enseña es la respuesta del daemon a la consulta o
  a la orden, nunca un estado supuesto; un arranque sin respuesta queda como «resultado
  desconocido» y no se repite. La primera vez el daemon construye la imagen: puede tardar minutos.
- **Lo que no hay**: borrar la caja (`box.reset` borra su home: se hace desde la CLI, que pide
  teclear el nombre). No está en `MainMethod`, así que ningún cliente del enlace puede enviarlo.
- **Nativo**: `MainMethod::BoxStatus|BoxStart|BoxStop`, solo en `DOT_METHODS` (Desktop no tiene
  caja); `CallAction::BoxStatus|BoxStart|BoxStop`, con arrancar y parar como órdenes que cambian
  algo (sin respuesta, `unknown`) y un plazo propio (`Timings.box_timeout`, 20 min). Comandos
  `dot_box_status`, `dot_box_start` y `dot_box_stop`, registrados como el resto (`lib.rs`,
  `build.rs`, `capabilities/default.json`, test de arquitectura).

- **Conectores (M17)**: el asistente puede tener servers MCP propios, los de `companion.mcp.servers`
  de la config global de la CLI (`~/.stratum/.stratumrc.json`); Dot no los configura ni los ve aparte. Lo que un
  conector no declare de solo lectura (`readOnlyTools`) pide aprobación cada vez, y esa aprobación
  sale en Dot como cualquier otra (con la concesión temporal si la sesión la admite).

**Cierre de M14** (2026-11-04):

- **Vista de inicio.** Dot abre en *Asistente* (`HOME_VIEW`); la cabina es la sección
  *Sessions*. Fuera del chat del asistente, `Esc` vuelve a él y, en el inicio, oculta la ventana. `Ctrl/Cmd+N`
  (chat nuevo) lleva a la cabina. Al conectar, la vista pide la sesión del asistente, así que
  abrir Dot la abre en el daemon si aún no existía.
- **Las cinco secciones** (dirección «Carril», 2026-12-24; `app/sections.ts`, `SectionNav`). *Chat ·
  Today · Memory · Sessions · System*, siempre a la vista: una barra abajo por debajo de 720 px y un
  carril a la izquierda en ancho. Un panel a la vez, a cualquier ancho; lo que no se ve no se monta
  (tampoco la pantalla de la caja). *Today* tiene *Agenda · Reminders · Routines · Watches* y
  *System*, *Box · Connectors · Telegram · Health* más las versiones, *Check for updates* y *Quit
  Dot*: cuatro pestañas como mucho, que caben a 360 px (antes eran nueve en una fila y a 440 px las
  tres últimas no se podían pulsar). *Chat* enseña cuántas solicitudes esperan si se está en otra
  sección. Desde 1040 px, al lado del chat van la agenda y la caja, en solo lectura.
- **Agenda** (`components/Agenda.tsx`, `protocol/agenda.ts`, puro): lo que viene, lo que se vigila y lo
  que ha pasado hoy, de `reminders.list`, `routines.list` y `watches.list`. Sin sondeo y sin calcular
  horarios: el próximo vencimiento lo da el daemon. Cada fila lleva a su panel.
- **Reposo** (`components/Rest.tsx`): tras 10 minutos sin nada nuevo, o con la conversación vacía, el
  chat enseña si algo espera (de **todas** las sesiones: «Nothing needs you» no se dice si otra
  espera, ni sin conexión), lo siguiente de la agenda y lo último que se dijo, con *Show the
  conversation*. Se puede escribir sin abrirla.
- **Escucha**: mientras se graba una nota, las tres capas de la marca ocupan la conversación,
  con el tiempo: juntas en silencio, se separan con la voz (`ListeningLayers`). El nivel lo da
  `dot_voice_level` (dBFS, solo de una nota empezada en esta ventana); con «reducir movimiento»,
  quietas.
- **Conversación nueva**: botón *New conversation* (**+**) en la barra del chat, con confirmación en la
  página y solo en reposo. El nativo envía `sessions.open { agent: 'companion', fresh: true }`
  (`dot_new_companion_conversation`, `CallAction::NewCompanionConversation`; agente y `fresh` fijos,
  `Timings.fresh_timeout` 10 min). El daemon archiva la actual y abre otra sin esperar al modelo: la
  resume después, en segundo plano, y la nueva hereda su memoria (`docs/protocol.md` §22.1; mientras,
  *Memory* dice «Still being summarized»). Dot sigue sin `sessions.close`: no puede cerrar ninguna
  sesión. Sin respuesta, «Result unknown» y se vuelve a pedir la del asistente (la que haya), sin
  repetir la orden. El panel *Memory* enseña lo heredado aparte, en «This conversation».
- **Dot compacto** (PRD §8.2): `Ctrl+Alt+D` (`Cmd+Alt+D` en macOS; hasta el 2026-11-27 era `Ctrl+Alt+Space`, que también usa la app de Claude de escritorio) o *Ask your
  assistant…* en la bandeja abren una ventana flotante sin marco, siempre encima y sin icono en la
  barra de tareas. Se cierra con `Esc`, con el atajo otra vez o al perder el foco. Enseña cuántas
  solicitudes esperan (solo el número). `Enter` entrega el texto y abre la principal en el
  asistente, que lo envía: un run nuevo o, si está trabajando, steering. Si no sale, se queda en su
  campo. `Shift+Enter` es una línea nueva. Si otra aplicación ya tiene el atajo, se anota en el log
  de Dot y la bandeja sigue sirviendo.
- **Cómo está hecho**: igual que las ventanas de desbloqueo y de confirmación (§13). La página
  es propia y estática (`src-tauri/ask/`), se sirve por el esquema `dot-ask` en su propio origen y
  **no tiene IPC**: no está en ninguna capacidad. Solo acepta peticiones de la ventana `ask` y con el
  `nonce` de la página servida (`src-tauri/src/ask.rs`; ventana y `nonce` nuevos en cada apertura). El
  lado nativo no conoce los DTOs: valida el texto (UTF-8, no vacío, ≤ 16 000 caracteres, sin
  recortar), lo entrega a `main` como `dot://event` `{ type: 'ask', text }` y no lo registra en el
  log. La principal lo guarda en `uiStore.pendingAsk` y la vista *Asistente* lo envía una vez, en
  cuanto tiene la sesión y su foto. El plugin `tauri-plugin-global-shortcut` solo lo usa el lado
  nativo: el webview no tiene su permiso. Tests: `src-tauri/src/ask.rs`, `tests/architecture.test.ts`,
  `src/app/AssistantHome.test.tsx` y, en la ventana real, `e2e/ask.e2e.mjs` (`npm run e2e:ask`,
  solo Windows: pulsa el atajo con `keybd_event`, así que no hay que tocar el teclado mientras corre).
- **Notas de voz** (M25 fase 4, PRD §23.11; protocolo §35, revisión 3). Se habla de dos formas, y
  en las dos el texto va **al campo para revisarlo**, nunca se envía solo:
  - **Atajo mantenido**: un toque de `Ctrl+Alt+D` abre el compacto como siempre; mantenerlo más de
    300 ms lo abre en «Listening…» con la barra de nivel y graba hasta soltarlo; luego
    «Transcribing…» y el texto en su campo. `Esc` mientras graba tira la nota. Mientras graba o
    transcribe, el compacto no se cierra al perder el foco.
  - **Botón de micro** junto a *Send* en el campo del chat (asistente y cabina): se mantiene pulsado
    (o `Espacio`/`Enter` con el foco en él) y se suelta para transcribir. Soltar fuera del botón,
    perder el foco de la ventana o cambiar de vista tira la nota.
  - Lo que ya hubiera escrito se queda delante y el cursor va al final. Al enviar, el mensaje lleva
    delante `[nota de voz, M:SS]` (`, recortada` si llegó a 300 s) **solo si el texto dictado sigue
    tal cual** en el campo: si se corrige, lo enviado ya es de la persona y va sin marca.
  - Menos de 0,5 s no se transcribe. Si el modelo no está, se dice que se descargue con
    `stratum voice download`: Dot no lo descarga. Una nota a la vez, como mucho 300 s.
- **Cómo está hecho**: graba **el lado nativo** (`src-tauri/src/voice.rs`, `cpal` sobre WASAPI, el
  micro por defecto del SO), lo pasa a PCM16 mono a 16 kHz y lo va subiendo al daemon con
  `voice.begin|append|end|cancel` mientras se graba. El audio nunca va a disco, al log ni a un
  webview. El webview principal solo puede **pedir** una nota (`dot_voice_start|stop|cancel`) y leer
  su nivel (`dot_voice_level`), y solo con la ventana visible y con el foco; al perderlo, el nativo la tira. Recibe el `result` de
  `voice.end` sin interpretar y lo valida con el schema del contrato. El compacto sigue sin IPC: su
  página pregunta el estado a `dot-ask` (`GET /voice`, cada 150 ms) y solo ve segundos, nivel y el
  texto final. Mientras graba, la bandeja dice «listening…».

Tests: `src/app/Assistant.test.tsx`, `src/app/AssistantHome.test.tsx` (inicio, secciones, agenda,
reposo y conversación nueva), `la_caja_solo_se_consulta_arranca_o_para_y_solo_desde_dot`
(`crates/dot-link/src/link.rs`), `tests/architecture.test.ts` y, en la ventana real,
`e2e/assistant.e2e.mjs`: abre al asistente sin directorio del cliente, enseña la caja tal como la
contesta el daemon (con un nombre propio y sin arrancarla), conversa con el prompt y las tools del
`companion`, ve vetado sin aprobación un `exec` a `local`, y tras cerrar Dot y reiniciar el daemon
vuelve la misma sesión con su conversación.

## 18. La pantalla de la caja (M15)

Dirección en `docs/PRD_STRATUM_DOT.md` §23.4; contrato en `docs/protocol.md` §21.1.

- **Pantalla en vivo, solo lectura** (*Screen*, en el panel de la caja): con la caja en marcha y con
  escritorio (`box.desktop`), Dot pide `box.screen` cada poco (`SCREEN_POLL_MS`: 1 s mientras el
  asistente la usa, 4 s si no, 15 s con la ventana oculta) y enseña la imagen que contesta el daemon.
  No hay forma de actuar en ella desde Dot (tomar el control queda fuera de M15). Un fallo se dice y
  no deja una imagen inventada.
- **Indicador y *Stop***: «The assistant is using the screen» cuando el run en curso del asistente
  tiene como última llamada una `screen_*` (`usingScreen`, `src/protocol/view.ts`: sale de la foto,
  no hay evento propio). *Stop* cancela ese run (`runs.cancel`, `useRunActions`) y, sin estado
  optimista, queda en «Stopping…» hasta que el daemon publica el run.
- **Visión del modelo**: Dot pide `models.list` y, si el modelo de la sesión del asistente está en la
  lista sin `vision`, avisa de que no puede usar la pantalla y de dónde se declara
  (`providers.<p>.models.<id>.vision`). Un modelo que la lista no trae no se da por «sin visión». En
  *New chat*, el selector marca `· vision`.
- **Nativo**: `MainMethod::BoxScreen` (solo en `DOT_METHODS`), `CallAction::BoxScreen` (consulta: no
  cambia nada; no se anota en el log, porque se pide cada poco) y el comando `dot_box_screen`,
  registrado como los demás. La respuesta cabe en un mensaje del enlace (JPEG ≤ 512 KiB).

Tests: `src/app/Assistant.test.tsx` (*la pantalla de la caja*), `la_caja_solo_se_consulta_arranca_o_para_y_solo_desde_dot`
y `tests/architecture.test.ts`.

## 19. Rutinas (M16)

Dirección en `docs/PRD_STRATUM_DOT.md` §23.5; contrato en `docs/protocol.md` §23. Una rutina es algo que
el asistente hace solo, a una hora o a intervalos, en su propia sesión. El planificador vive en el
daemon: Dot solo las ve y las gobierna.

- **Panel *Routines*** (`src/components/RoutinesPanel.tsx`, en la vista *Asistente* bajo la caja): lista
  con nombre, horario, siguiente vencimiento en hora local, habilitada o no, si se está ejecutando, el
  último resultado (estado, hora y resumen recortado), el último intento que no arrancó (`skipped-busy`,
  `missed`, `failed-to-start`), el `scheduleError` y, si `origin === 'agent'`, «Proposed by the
  assistant». Por rutina: *Run now*, *Enable/Disable*, *Edit*, *Open* (su sesión, en el detalle de la
  cabina como cualquier otra) y *Delete* (confirmación dentro de la página; borra también su
  conversación). El formulario pide nombre, horario (con ayuda `30m`/`2h`/`1d`/cron de 5 campos en hora
  local), prompt, modelo opcional (de `models.list`) y topes opcionales.
- **Sin estado optimista.** Lo que se ve es la última `routines.list` o la respuesta de la mutación
  (`stores/routineStore.ts`). Una mutación sin respuesta es «Result unknown» y no se repite sola. Un
  `INVALID_PARAMS` se pinta junto a su campo (el lado nativo pasa el mensaje, no la lista `issues`:
  `routineFieldOf` lee «Invalid <campo>: …»); `UNAVAILABLE` `read-only` / `routines-disabled` se
  explican en el panel. Con el almacén en solo lectura no se puede cambiar nada.
- **Cuándo se refresca la lista** (`src/app/routines.ts`): al abrir la vista, tras cada mutación y
  cuando por la suscripción llega el inicio o el fin de un run de una sesión con `routineId`
  (`watchRoutineRuns`, llamado desde `bridge/connect.ts`). Ningún sondeo. Si el fin del run llega antes
  de que el daemon anote su `lastResult`, se relee una vez a los 1,5 s. Un fin que se pierde (Dot
  desconectado) no se avisa después: la foto no lo repite.
- **Marca en la lista de sesiones**: una sesión con `routineId` lleva «Routine · <nombre>» (de la
  última lista; sin ella, «Routine»).
- **Aviso del sistema** (la primera notificación de Dot). Al terminar un run de una rutina
  (`routine-notices.ts`, puro): título «<nombre> finished|failed|was cancelled», cuerpo el `summary` de
  **ese** run recortado a 200 caracteres (ya redactado por el daemon) o, si no hay, el estado. Una vez
  por `runId` (memoria), y ninguno si la ventana tiene el foco y esa sesión está delante. El webview no
  tiene el permiso del plugin: pide `dot_notify_routine { title, body, sessionId }` y el lado nativo
  (`src-tauri/src/notify.rs`) lo deja en texto plano acotado (120 / 400 caracteres) y lo muestra:
  en Windows con `tauri-winrt-notification` 0.8 (la crate que el plugin usa por debajo, sin sonido,
  con el mismo AppUserModelID: `dev.stratum.dot` instalado, el de PowerShell desde `target/`); en el
  resto con `tauri-plugin-notification` 2.8.0. Sin acciones: un aviso nunca aprueba ni deniega nada.
- **El clic.** En el escritorio el plugin no avisa de que se pulsó la notificación (`onAction` es de
  móvil).
  - **Windows**: el evento `Activated` del aviso llega al proceso de Dot mientras sigue abierto, y
    `on_click` trae la ventana (`show_main`) y emite `open-session`: la interfaz selecciona esa
    sesión (solo la selecciona). Sin plazo, y no depende del foco. *Probado en real 2026-11-01* con
    Dot instalado (NSIS). Antes se fiaba del foco, y al pulsar no pasaba nada: el acceso directo de
    NSIS no lleva activador COM, así que Windows cierra el aviso sin relanzar ni activar la app.
    Con Dot cerrado, pulsar no lo abre.
  - **Resto**: Dot recuerda la sesión de la última notificación mostrada y, si la ventana principal
    **recibe el foco en los 30 s siguientes** (`FOCUS_WINDOW`), emite `open-session`. Se consume con
    el primer foco. Límites: darle el foco a mano justo después es, desde aquí, lo mismo que pulsar,
    y una notificación pulsada pasados 30 s solo trae la ventana al frente.
- **Nativo**: `MainMethod::RoutinesList|Add|Update|Remove|Run`, solo en `DOT_METHODS`;
  `CallAction::Routines*` con parámetros tipados y cerrados (`RoutineLimits`, `RoutinePatch` con
  `clear_model`/`clear_limits` para el `null` del contrato; topes del contrato comprobados antes de
  salir; el `prompt` viaja tal cual y no va al log). `add`, `update`, `remove` y `run` son órdenes que
  cambian algo (`operationId` propio, sin respuesta `unknown`, nunca se reenvían); `list`, una consulta.
  Comandos `dot_routines_list|add|update|remove|run` y `dot_notify_routine`, registrados como el resto.

Tests: `src/app/Routines.test.tsx`, `src/protocol/routine-notices.test.ts`, `link.rs` (unidad) y
`las_rutinas_solo_salen_por_dot_y_las_mutaciones_llevan_operation_id` (`tests/link.rs`),
`wire.rs` y `tests/architecture.test.ts` (el webview no tiene permiso de notificaciones).

## 20. Concesiones con caducidad (M17)

«Permitir 10, 30 o 60 minutos» al aprobar: el anfitrión no vuelve a preguntar por esa tool sobre ese target
durante ese tiempo (`docs/protocol.md`; reglas en `protocol/resolve.ts`).

- **Dónde se ofrece**: la tarjeta de aprobación (`InteractionCard`) enseña «Allow for… 10 / 30 / 60 min» solo si
  `ProtocolApproval.grantable` y la regla compartida lo admite (`approvalChoices(...).grant`, que usa
  `checkApprovalResolution(..., { minutes })`): nunca en lo forzado, con frase ni junto a «toda la sesión».
- **Pasa por la confirmación nativa**: `dot_approve` admite `grant_minutes`; `dot-link` valida la duración y la
  ventana nativa la enseña («Allow for 30 minutes» y qué abarca) antes de enviar `approvals.resolve` con
  `grant: { minutes }`. El webview solo pide; la autoridad sigue siendo el broker.
- **Lista y revocar**: `GrantsPanel` (en `SessionDetail`, también en la vista *Asistente*) pinta
  `snapshot.grants`: tool, target y minutos que quedan (hacia arriba; se refresca cada 30 s). Una concesión con
  `expiresAt` pasado se oculta aunque no haya llegado su `grant.ended`. *Revoke* llama a `grants.revoke`
  (`dot_grants_revoke`, `MainMethod::GrantsRevoke`; Desktop hace lo mismo con `desktop_revoke_grant`): **va por la conexión principal con la
  capacidad `control`**, sin broker ni confirmación nativa, porque solo resta autoridad. Sin optimismo: la fila
  la retira la foto (`grant.ended`); un error se enseña y un «sin respuesta» no se repite.
- Tests: `src/app/Grants.test.tsx`, `link.rs` (unidad), `revocar_una_concesion_sale_por_la_conexion_principal_con_operation_id`
  (`tests/link.rs`), `wire.rs` y `tests/architecture.test.ts`.
- *Probado en real 2026-11-04*: `npm run e2e:memory` (`e2e/memory.e2e.mjs`, la ventana con tauri-driver, un `stratumd`
  real y un modelo real de NaN, `NAN_API_KEY`): una decisión sembrada sale con «Extracted automatically» y el secreto
  tapado; el companion guarda con `store_decision` y el panel la enseña al terminar el turno con «Saved by the
  assistant in conversation …» y *Open*; buscar la encuentra (embeddings reales); *Keep* no borra y *Forget* la quita
  del panel y de `decisions.json`; «This conversation» responde. El E2E destapó que `store_decision` no guardaba la
  sesión (solo lo hacía la extracción automática): ahora guarda `session_id` (`tools/memory/store-decision.test.ts`).

## 21. Inspector de memoria (M17)

Ver, buscar y olvidar lo que recuerda el asistente (`companion`), con su procedencia (PRD §23.6). **Nada de lo
recordado decide permisos, aprobaciones ni guardas**: el panel lo dice y no hay ningún camino de la memoria a esas
decisiones.

- **Qué enseña**: `MemoryPanel` (vista *Asistente*, tras *Routines*) pide `memory.decisions` al abrir con conexión
  y cuando termina el run activo del asistente (`activeRun` pasa de no nulo a nulo); no hay sondeo. Cada decisión:
  título, tipo, importancia, fecha local y tags; al desplegarla, el contenido (texto plano, ya redactado por el
  daemon; puede faltar en un daemon anterior) y la procedencia: «Saved by the assistant» (`source: 'agent'`),
  «Extracted automatically from a conversation» (`'auto'`) u «Origin not recorded». Con `sessionId` se nombra la
  conversación y, si Dot la conoce, *Open* la abre. Sin consulta salen las últimas; con consulta, la búsqueda
  semántica del daemon; vaciarla vuelve a las últimas.
- **El nativo fija la memoria**: `CallAction::MemoryDecisions { query }` y `MemoryForget { decision_id }` mandan
  siempre `"agent": "companion"`; el webview no elige de quién es la memoria (superficie mínima). La consulta se
  recorta y se acota a 2000 caracteres (`LIMITS.queryChars`); el límite es 200. Ni la consulta ni lo recordado
  llegan a una línea de log nativa (`memory-decisions` y `sessions.memory` no se registran; `memory-forget` solo
  deja su nombre).
- **Olvidar** (`memory.forget`, capacidad `control`, `operationId` propio): confirmación **en la página** («Forget
  “…”? The assistant will no longer recall it.»), conexión principal, sin broker ni confirmación nativa porque solo
  resta (no es autoridad). **Sin optimismo**: la fila no se quita a mano; tras la respuesta se vuelve a pedir la
  lista. `removed: false` → «It was already gone.»; sin respuesta → «Result unknown…», no se repite.
- **Memoria de sesión** (M11), en solo lectura: sección plegada «This conversation» (con la sesión del asistente);
  pide `sessions.memory` al abrirla y con *Refresh*, y enseña el resumen y los items `active`.
- **Métodos y comandos**: `MainMethod::MemoryDecisions|MemoryForget` y, para Dot, `SessionsMemory`, solo en
  `DOT_METHODS` (Desktop no gana nada); `dot_memory_decisions`, `dot_memory_forget`, `dot_session_memory`. El
  test de `wire.rs` que vetaba el prefijo `memory.` admite exactamente estos dos.
- Tests: `src/app/Memory.test.tsx`, `link.rs` (unidad), `la_memoria_del_asistente_sale_por_dot_con_el_agente_fijado_y_no_por_desktop`
  (`tests/link.rs`), `wire.rs` y `tests/architecture.test.ts`.

## 22. Telegram (M18)

Dirección en `docs/PRD_STRATUM_DOT.md` §23.11; contrato en `docs/protocol.md` §24. Dot no configura
el bot (el secreto se teclea en una terminal, `stratum channels telegram setup`): enseña el canal,
empareja chats y los desempareja.

- **Panel *Telegram*** en la vista *Asistente* (sección *System*). Pinta lo que contesta `channels.status`, que se consulta al abrir el panel, cada 2 s
  **solo** mientras se está emparejando y tras cada orden: sin estado optimista. Por estado:
  sin configurar, apagado, fichero que no vale, de un Stratum más nuevo o bot rechazado (cada uno
  dice qué hacer); escuchando, con el bot, el último fallo del sondeo y los emparejados.
- **Emparejar** (dos pasos): *Pair a chat* → `channels.pairBegin` (conexión principal, `control`)
  enseña el enlace `t.me/<bot>?start=<código>` y el código. Cuando alguien lo manda al bot, el panel
  enseña el candidato (nombre, `@usuario`, id) y *Pair…* llama a `dot_channels_pair_confirm`: el lado
  nativo abre la **confirmación nativa** (`ApproverAction::PairTelegram`), que lee el candidato **del
  daemon** (`channels.status`, no del webview), avisa de lo que da (hablar con el asistente y
  aprobar desde Telegram) y, confirmado, vuelve a comprobar que el candidato sigue siendo ese antes
  de enviar `channels.pairConfirm` por la **conexión de aprobador** (`ApproverMethod`, `approve`).
  Sin la autoridad desbloqueada el botón está apagado y se ofrece *Unlock…*. Sin respuesta, «Result
  unknown» y no se repite.
- **Desemparejar** solo resta: confirmación en la página y `channels.unpair` por la conexión
  principal, sin broker.
- **Marca en la conversación**: un mensaje del usuario con `via: 'telegram'` lleva «From Telegram».
  Solo procedencia.
- **Resolver desde Telegram** se ve en lo resuelto como «from Telegram» (`resolverLabel`,
  `ProtocolResolver.kind: 'channel'`).
- Nativo: `MainMethod::ChannelsStatus|ChannelsPairBegin|ChannelsUnpair` solo en `DOT_METHODS`
  (Desktop no), `ApproverMethod::ChannelsPairConfirm`, `CallAction::Channels*`,
  `dot_channels_status|pair_begin|pair_confirm|unpair`. La ventana de confirmación (`confirm.js`)
  pinta `pairing` en vez de la sesión.

Tests: `src/app/Telegram.test.tsx`, `crates/dot-link/tests/confirm.rs`
(`emparejar_telegram_se_confirma_con_lo_que_dice_el_daemon`), unidad en `confirm.rs`, `approver.rs`
y `link.rs`, y el de arquitectura.

## 23. Conectores del asistente (M20, fase 3)

Dirección en `docs/PRD_STRATUM_DOT.md` §23.11; contrato en `docs/protocol.md` §29
(`connectors.*`). Dot no escribe ni instala conectores: enseña el catálogo del daemon, activa y
desactiva.

- **Panel *Connectors*** en la vista *Asistente* (sección *System*). Pinta lo
  que contesta `connectors.list`, que se pide al abrir el panel y tras cada orden: sin estado
  optimista. Por conector: nombre, versión, descripción, estado (*Enabled* / *Disabled*), cada tool
  con su marca «read-only» o «asks approval», a qué se conecta y lo que necesita. Arriba, el estado
  de la caja de conectores; con conectores activos y la caja sin correr, el aviso «Enabled
  connectors are not offered to the assistant until the box is running». Si `readOnly` (fichero
  dañado o de un Stratum más nuevo), las acciones se apagan con un aviso.
- **Activar suma capacidad**: *Enable…* llama a `dot_connectors_enable`. El lado nativo abre la
  **confirmación nativa** (`ApproverAction::EnableConnector`, `is_connector()`, sin sesión), que lee
  el conector **del daemon** (`connectors.list`, nunca del webview) y enseña nombre, versión,
  descripción, cada tool con «read-only» o «asks approval» (y «+N more»), «Connects to» y «Needs».
  Confirmado, vuelve a comprobar que el conector sigue ahí y desactivado y envía
  `connectors.enable` por la **conexión de aprobador**. Ya activo o fuera del catálogo → `NOT_FOUND`
  / `no-connector` y no se abre ventana. Sin la autoridad desbloqueada el botón está apagado y se
  ofrece *Unlock…*. Sin respuesta, «Result unknown» y no se repite. Ningún evento de sesión cancela
  la ventana.
- **Desactivar** solo resta: confirmación en la página y `connectors.disable` por la conexión
  principal (`control`), sin broker.
- **Lo que pide un conector** (fase 4: tokens, la URL de un servicio) se configura **solo por
  terminal**, con `stratum connectors setup <id>`. Dot no tiene dónde teclearlo: un secreto no pasa
  por el webview ni por el protocolo. El panel dice qué falta (`needs[].configured`) y la orden.
- Nativo: `MainMethod::ConnectorsList|ConnectorsDisable` solo en `DOT_METHODS`;
  `ApproverMethod::ConnectorsEnable`; `valid_connector_id`. Desktop no activa conectores.

Tests: `src/app/Connectors.test.tsx`, `crates/dot-link/tests/confirm.rs`
(`activar_un_conector_*`), el E2E con la app real `e2e/connector-catalog.e2e.mjs`
(`npm run e2e:connector-catalog`: desbloquear, cancelar y confirmar en la ventana nativa, Home Assistant
sin configurar, desactivar; hecho el 2026-11-12), `tests/link.rs` (`los_conectores_se_listan_y_se_desactivan_*`), unidad
en `confirm.rs`, `approver.rs` y `link.rs`, y el de arquitectura.

## 24. Recordatorios (M21)

Los avisos que el `companion` deja con su tool (`docs/protocol.md` §30). El daemon los guarda y a su
hora los **entrega**, sin lanzar ningún run; Dot los enseña y los cancela, y avisa al sistema.

- **Panel *Reminders*** en la vista *Asistente* (sección *Today*). Pinta lo
  que contesta `reminders.list`, que se pide **al abrir la vista, tras cancelar y al llegar un
  `reminder.due`**, nunca por sondeo: sin estado optimista, lo que se ve es la lista o la respuesta
  de la cancelación. Los pendientes van por hora, con su texto y la hora local («today 21:30»,
  «tomorrow 18/11 09:00» o la fecha) y *Cancel* (solo con `control`). Lo entregado y cancelado de
  los últimos 7 días va en una sección plegada *Recent*, con «late` si el daemon lo marca. Con el
  almacén en solo lectura (`readOnly`), un aviso y sin *Cancel*. Sin conexión o sin capacidad, como
  los demás paneles.
- **Cancelar solo resta**: `dot_reminders_cancel` → `reminders.cancel` (`control`) por la conexión
  principal, sin confirmación nativa. Un resultado desconocido dice «Result unknown» y no se
  reintenta solo. Crear no se puede desde Dot: no hay `reminders.add`, los pone el `companion`.
- **El aviso**: `protocol/reminder-notices.ts` (puro) saca los `reminder.due` **válidos** de los
  eventos sin validar (con `reminderSchema`) y arma el aviso —título «Reminder», el texto y, si se
  entregó tarde, « (late: was due HH:MM)»—. Un `NoticeLedger` (el de rutinas) lo da una sola vez por
  id, porque la suscripción puede repetir. Lo muestra el lado nativo por el mismo camino que el
  aviso de una rutina: `dot_notify_reminder` → `notify.rs` (texto plano y acotado; sin el texto en el
  log). Pulsarlo abre la vista *Asistente* en la pestaña *Reminders*: `open-view` con
  `view: 'reminders'` (en Windows, el `Activated` del aviso; en el resto, el foco en los 30 s
  siguientes, que `PendingNotice` recuerda con `NoticeTarget`). Un aviso **solo informa**: sin
  acciones y sin resolver nada. Si la persona ya está mirando esa pestaña con la ventana delante,
  no se avisa.
- Nativo: `MainMethod::RemindersList|RemindersCancel` solo en `DOT_METHODS`, `CallAction::Reminders*`
  (cancelar es `mutating`), comandos `dot_reminders_list|cancel` y `dot_notify_reminder`. Desktop no
  los tiene.

Tests: `src/app/Reminders.test.tsx`, `src/protocol/reminder-notices.test.ts`, `tests/link.rs`
(`los_recordatorios_se_listan_y_se_cancelan_por_la_principal`), unidad en `link.rs` y `wire.rs`, y el
de arquitectura.

## 25. Vigilantes (M22)

Condiciones sobre una comprobación de un conector que el daemon evalúa sin el LLM y que avisan
cuando saltan (`docs/protocol.md` §31). Dot los enseña, los pausa, los reanuda y los quita, y avisa
al sistema. **No los crea**: `watches.add` exige `approve` y lo usan la propuesta confirmada del
agente (`propose_watch`) y `stratum watches add`.

- **Panel *Watches*** en la vista *Asistente* (sección *Today*). Pinta lo
  que contesta `watches.list`, que se pide **al abrir la vista, tras cada acción y al llegar un
  `watch.notice`**, nunca por sondeo y sin estado optimista. Cada vigilante lleva su nombre,
  `conector · comprobación`, la condición legible, el intervalo, el estado y las marcas *Firing*,
  *Cannot check* (`health: failing`), *Suspended*, *Last fired HH:MM* y *By the assistant*
  (`origin: 'agent'`). *Pause*/*Resume* y *Remove* (con confirmación en la página) solo con
  `control`, sin `readOnly` y con planificador.
- **Pausar, reanudar y quitar** van por la conexión principal (`watches.pause|resume|remove`,
  `control`), sin confirmación nativa: solo restan o devuelven lo ya aprobado. Un resultado
  desconocido dice «Result unknown» y no se reintenta solo.
- **El aviso**: `protocol/watch-notices.ts` (puro) saca los `watch.notice` **válidos** y arma el
  título según `kind` (*Watch*, *Watch resolved*, *Watch cannot check*, *Watch paused by Stratum*)
  con el texto que compuso el daemon. Un `NoticeLedger` lo da una sola vez por
  `watchId:kind:at`. Lo muestra el lado nativo como el de un recordatorio: `dot_notify_watch` →
  `notify.rs`, y pulsarlo abre la pestaña *Watches* (`open-view` con `view: 'watches'`,
  `NoticeTarget::Watches`). Solo informa.
- **Avisos de degradación** (M23): `protocol/health-notices.ts` (puro) saca los `health.notice`
  **válidos** (`overview`) y arma el título (*Assistant · a connector needs attention*, *the box needs
  attention* o *working again*) con el texto del daemon; `app/health-notices.ts` los da una sola vez
  por `cause:kind:at` y llama a `dot_notify_health` → `notify.rs`. Pulsarlo abre la pestaña *Health*
  (`open-view` con `view: 'health'`, `NoticeTarget::Health`), que pide su diagnóstico al abrirse.
  Solo informa.
- Nativo: `MainMethod::WatchesList|WatchesPause|WatchesResume|WatchesRemove` solo en `DOT_METHODS`
  (nunca `watches.add`, que el test de arquitectura prohíbe), `CallAction::Watches*` (las tres
  mutaciones son `mutating`), comandos `dot_watches_list|pause|resume|remove` y `dot_notify_watch`.

Tests: `src/app/Watches.test.tsx`, `src/protocol/watch-notices.test.ts`, `tests/link.rs`
(`los_vigilantes_se_listan_pausan_reanudan_y_quitan_por_la_principal`), unidad en `link.rs` y
`wire.rs`, y el de arquitectura.
