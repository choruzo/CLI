# pilot — manejar Stratum como una persona

Abre la CLI, Stratum Desktop y Stratum Dot **de verdad** y deja manejarlas con
órdenes sueltas: mirar, pulsar, teclear, capturar. Está pensado para que un
agente (o tú, desde un terminal) valide un cambio en la aplicación real sin
escribir antes un guion.

```bash
alias pilot='node scripts/pilot/pilot.mjs'     # desde la raíz del repo; sin dependencias propias

pilot build                 # compila lo que no esté al día
pilot up                    # HOME, proyecto, modelo guionizado y stratumd, todo temporal
pilot open dot --look       # abre la ventana y la enseña como texto
pilot reply 'Hola, soy el mock'
pilot type dot 'hola' --enter
pilot wait dot 'soy el mock' --look
pilot shot dot              # PNG; imprime la ruta
pilot down                  # cierra y borra todo
```

`pilot --help` tiene todas las órdenes.

## Cómo es por dentro

`pilot up` deja un proceso en segundo plano (`server.mjs`), el **laboratorio**.
Cada orden posterior es un proceso corto que le habla por un pipe local. El
laboratorio reutiliza los arneses que ya había: el pseudo-terminal de
`stratum-cli/scripts/tui/` y `tauri-driver` + el cliente WebDriver de
`stratum-desktop/e2e/`.

- **Aislado.** HOME y proyecto propios; no toca `~/.stratum` ni tu `stratumd`.
  Lo que se abre en un laboratorio lo comparte: una sesión de la CLI se ve en
  Dot y en Desktop, como en la vida real.
- **`look` es la pantalla como texto.** En un terminal, lo que se ve. En una
  ventana, un esquema con una referencia por elemento manejable (`[e12]`), que
  vale mientras el elemento siga ahí. `click` y `--into` aceptan la referencia, el nombre o
  `css=…`; un nombre que casa con varios no se elige: se listan.
- **El modelo contesta lo que le digas.** `reply` encola respuestas (texto o
  JSON: `{ reasoning, text, tool, args, delay, usage }` o `{ error, message }`),
  una por llamada del agente. Con la cola vacía contesta el guion de
  `stratum-cli/scripts/tui/mock-llm.mjs` o el de `up --script`. `requests`
  enseña lo que recibió.
- **Modelo real.** `up --config f.json` sustituye bloques enteros de la config:
  con un `provider` propio, ese es el que se usa (y `reply` no pinta nada).
- **Se apaga solo** tras 45 minutos sin órdenes.

## Aprobar en Dot y en Desktop

El laboratorio tiene su propia clave de aprobador (la da `pilot status`), que
solo vale en su HOME. Desbloquear y confirmar se hacen en ventanas nativas
aparte: `pilot windows dot` las lista y `pilot window dot <n>` cambia a una. Al
cerrarse, se vuelve solo a la principal.

## Trampas

- **Lo que se aprueba se ejecuta** en este equipo, con tu usuario y con el
  proyecto temporal como directorio. El laboratorio aísla la configuración, no
  el sistema: no encoles órdenes que no lanzarías a mano.
- **Binario viejo.** `up` y `open` avisan si el código ha cambiado desde el
  último `pilot build`. Compilar con otra orden (`npm run build`) también sale
  como «no se sabe»: `pilot` solo responde de lo que compiló él.
- **`pilot build cli` reescribe `stratum-cli/dist`.** Si tu `stratumd` corre
  desde el repo, usará lo nuevo la próxima vez que arranque.
- **Un solo Dot en el equipo.** Con el tuyo abierto, `open dot` se niega.
- **Las ventanas salen en tu pantalla** mientras se prueban.
- **`msedgedriver` (Windows).** Se busca en `~/.stratum-e2e-tools/v<N>/`, el de
  la versión de WebView2 o el más nuevo anterior; `STRATUM_E2E_NATIVE_DRIVER`
  manda. `pilot doctor` dice cuál usa. Descarga:
  `https://msedgedriver.microsoft.com/<versión>/edgedriver_win64.zip`.
- **El texto de la ventana es el que pinta el CSS**: un título con
  `text-transform` sale en mayúsculas. `wait` no distingue mayúsculas.

## Pruebas

```bash
node --test scripts/pilot/pilot.test.mjs   # sin abrir nada
node scripts/pilot/smoke.mjs [cli desktop dot]   # el recorrido por las tres apps
```

`pilot` no sustituye a las suites: lo que merezca quedar cubierto va a
`tui:smoke` o a los `e2e/` de cada app.
