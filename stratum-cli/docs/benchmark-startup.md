# Arranque de Stratum CLI en Windows

Windows 11, Node 22.20.0. [Muestras en milisegundos](benchmark-startup-windows.json).
Cada fila compara el build anterior con el que carga los comandos bajo demanda.
Se alternó el orden de los dos builds, con una ejecución de calentamiento por caso y
build y cinco procesos nuevos medidos por cada uno. Las cachés del sistema estaban calientes.

| Comando | Mediana anterior (ms) | Mediana nueva (ms) |
| --- | ---: | ---: |
| `--version` | 1655 | 152 |
| `--help` | 1698 | 139 |
| `config list --global --json` | 1598 | 186 |
| `daemon status --json` | 1567 | 435 |
| `ps --help` | 1579 | 177 |
| `run --help` | 1602 | 136 |
| `chat --help` | 1619 | 145 |
| `chat` hasta el primer prompt | 2082 | 1988 |

Los siete comandos breves miden hasta la salida del proceso con perfil temporal.
El script comprueba stdout, stderr y código de salida. El daemon está ausente en ese perfil
y se espera código 1. Para el chat se mide hasta ver «Escribe tu primer mensaje» en
ConPTY con un proveedor simulado. Los rangos del chat se solapan (1941–2331 y
1927–2260 ms). Con cinco muestras no se puede atribuir una mejora estable al chat.

## Repetición

Desde stratum-cli, conservar el directorio dist completo del primer build como
dist-before antes de compilar el segundo. La carga dinámica necesita los módulos
que acompañan a index.js. Ambos builds deben resolver las mismas dependencias.

```powershell
npm run build
node scripts/benchmark-startup.mjs dist-before/index.js dist/index.js
node scripts/tui/benchmark-startup.mjs dist-before/index.js dist/index.js
```

Sin argumentos se mide solo el build actual. Cada línea JSON incluye las series
en el mismo orden que las rutas de entrada.

## Segunda medición con el chat optimizado

[Muestras de la segunda comparación](benchmark-chat-windows.json). Se repitió el
protocolo anterior con los dos builds consecutivos. La referencia de esta ronda
ya incluye la carga bajo demanda de los comandos. ConPTY se ejecutó sin WT_SESSION,
por lo que ninguno de los dos builds mostró la animación de Windows Terminal.

| Comando | Antes (ms) | Después (ms) |
| --- | ---: | ---: |
| `chat` hasta el primer prompt | 1941 | 1071 |
| `--version` | 132 | 136 |
| `--help` | 131 | 132 |
| `config list --global --json` | 165 | 176 |
| `daemon status --json` | 432 | 456 |
| `ps --help` | 172 | 186 |
| `run --help` | 134 | 133 |
| `chat --help` | 130 | 140 |

El primer prompt tarda un 44,8 % menos (1912–2113 frente a 1054–1117 ms).
Ink y es-toolkit se empaquetan juntos. El SDK de MCP, SSH y el resaltado de
código se cargan al usarlos. El ensayo no mide el coste de ese primer uso,
la conexión a servidores configurados ni la primera respuesta de un modelo real.
Seis comandos breves subieron entre 1 y 24 ms de mediana, con rangos solapados.

## Primera respuesta visible con un modelo real

Windows 11 y ConPTY, con el alias qwen4 de LiteLLM en la red local y razonamiento
medio configurado. [Muestras en milisegundos](benchmark-response-windows.json).
Se ejecutaron dos series de seis procesos independientes. Se guardó la muestra 0 de
cada serie como calentamiento y se excluyó de las medianas. No se reinició el
servidor ni se controló su caché. Los primeros intentos duraron 5385 y 3365 ms.

| Intervalo | Serie 1 | Serie 2 | Mediana conjunta | Rango conjunto |
| --- | ---: | ---: | ---: | ---: |
| Arranque hasta el prompt | 1115 | 1068 | 1068,5 | 1008–1176 |
| Pegado hasta Enter | 62 | 62 | 62 | 62–63 |
| Enter hasta «azul» | 2368 | 2376 | 2372 | 2304–2428 |
| Arranque hasta «azul» | 3498 | 3504 | 3501 | 3463–3606 |

Cada proceso usa un proyecto y HOME temporales, sin plugins, en modo de solo lectura
y con extracción de decisiones desactivada. El script pega la misma pregunta sobre
el color del cielo, pulsa Enter y busca «azul» en la pantalla cada 50 ms. El tiempo
incluye red, razonamiento y renderizado. No se mide el primer token del servidor.
Las medianas de los intervalos se calculan por separado.

Desde stratum-cli, después de compilar, ejecutar
`node scripts/tui/benchmark-response.mjs litellm` una vez por serie.
El argumento elige el proveedor del perfil global y utiliza su modelo configurado.
Cada ejecución envía seis consultas reales.

## Desglose del primer turno con qwen4

[Datos de las fases y control de repetición](benchmark-phases-windows.json).
Desde stratum-cli con el build ESM local, ejecutar
`node scripts/tui/benchmark-response.mjs litellm --paired` para lanzar 12 consultas
reales o sustituir `--paired` por `--phases` para las seis del agente.
La sonda se precarga solo en el proceso de prueba y depende de los nombres
de las clases del build sin minificar. No usar su arranque para comparar builds.

Se alternó el orden de los escenarios en seis pares, descartando el primer par
como calentamiento. En ambos se preparó el turno completo. El control reemplazó
los mensajes por la pregunta y quitó las herramientas justo antes de fetch.
Cada pregunta llevaba una referencia temporal única. Las diez muestras medidas
emitieron razonamiento y declararon cero tokens de entrada reutilizados.

| Medianas en ms salvo tokens | Agente | Pregunta sola |
| --- | ---: | ---: |
| Tokens de entrada | 8857 | 55 |
| Enter hasta la entrada al agente | 4 | 4 |
| Preparación del turno hasta el proveedor | 34 | 33 |
| Proveedor hasta fetch | 1 | 1 |
| Fetch hasta cabeceras | 141 | 119 |
| Cabeceras hasta primer fragmento de razonamiento | 2028 | 127 |
| Primer razonamiento hasta primer texto | 91 | 193 |
| Primer texto hasta detectar «azul» en pantalla | 95 | 106 |
| Enter hasta detectar «azul» | 2378 | 622 |

Las medianas se calculan por intervalo. De fetch al primer razonamiento se midieron
2157 ms (2060–2172) y 246 ms (205–287). Los 1911 ms de diferencia son compatibles
con un coste alto de procesar la entrada. También cambian las herramientas y el
comportamiento del modelo. LiteLLM no desglosa cola, prefill ni ejecución de GPU.
El razonamiento declarado fue de 23 y 33 tokens de mediana, respectivamente.

La conexión TCP independiente al mismo host y puerto antes de cada proceso tardó
5,26 y 5,29 ms de mediana. Es una referencia de red que incluye el establecimiento
de conexión y, si procede, DNS. No mide la transferencia del cuerpo ni el salto al
backend. El overhead declarado por LiteLLM fue de 16,45 y 11,21 ms. Esas dos
referencias no se suman al recorrido. La detección visual usa sondeo cada 50 ms.

En el diagnóstico previo, repetir literalmente la consulta corta produjo texto
sin fragmentos de razonamiento aunque se declararon 59 tokens de razonamiento.
Se conservaron esos seis ensayos aparte. No hubo confirmación de acierto de caché.
