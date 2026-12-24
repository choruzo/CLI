---
name: pilot
description: Maneja la CLI, Stratum Desktop y Stratum Dot de verdad (mirar, pulsar, teclear, capturar) en un laboratorio aislado con modelo guionizado, para validar un cambio en la aplicación real. Úsalo tras implementar algo que se vea o se toque en cualquiera de las tres, o para reproducir un fallo que cuenta el usuario.
---

`node scripts/pilot/pilot.mjs` (desde la raíz del repo; `--help` y `scripts/pilot/README.md` lo cuentan entero). Cada orden es un proceso corto; el laboratorio sigue vivo entre ellas, así que mira, decide y actúa.

1. `pilot doctor` y `pilot build <app>`. En frío, Desktop y Dot tardan minutos: lánzalo en segundo plano y **no abras esa app mientras compila**. Un `AVISO` de binario viejo no se ignora: estarías validando otro código.
2. `pilot up`, `pilot open <cli|desktop|dot> --look`.
3. Prepara lo que dirá el modelo con `pilot reply …` (una respuesta por llamada del agente; tras una tool hace falta otra) y actúa: `type … --enter`, `click`, `key`, `wait … --look`.
4. Mira: `look` para el contenido, `shot` + `Read` del PNG para el aspecto. Si algo no cuadra, `console`, `logs --grep` y `requests`.
5. `pilot down` siempre, también si algo falló.

Reglas:

- Prueba el cambio, no el arranque: llega a la pantalla afectada, haz lo que haría la persona y también lo que podría romperlo (vacío, cancelar, ventana estrecha con `size`).
- Lo que se apruebe **se ejecuta en este equipo**. Solo órdenes inocuas sobre el proyecto temporal.
- Si Dot dice que ya hay uno abierto, es el del usuario: pídele que lo cierre, no lo mates.
- Un modelo real (`up --config`) solo si el usuario lo pide.
- Para la TUI sola y con un escenario repetible, sigue valiendo la skill `tui-test`. Lo que merezca quedarse va a `tui:smoke` o a los `e2e/` de la app.
- Informa de lo que viste, y distingue lo comprobado de lo que no llegaste a manejar.
