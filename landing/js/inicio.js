/* Stratum — portada: logo ASCII y demo interactiva. Usa js/base.js. */

/* ═══ Logo ASCII (ANSI Shadow) ═════════════════════════════════════════════ */

const GLYPHS = {
  S: ["███████╗", "██╔════╝", "███████╗", "╚════██║", "███████║", "╚══════╝"],
  T: ["████████╗", "╚══██╔══╝", "   ██║   ", "   ██║   ", "   ██║   ", "   ╚═╝   "],
  R: ["██████╗ ", "██╔══██╗", "██████╔╝", "██╔══██╗", "██║  ██║", "╚═╝  ╚═╝"],
  A: [" █████╗ ", "██╔══██╗", "███████║", "██╔══██║", "██║  ██║", "╚═╝  ╚═╝"],
  U: ["██╗   ██╗", "██║   ██║", "██║   ██║", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
  M: ["███╗   ███╗", "████╗ ████║", "██╔████╔██║", "██║╚██╔╝██║", "██║ ╚═╝ ██║", "╚═╝     ╚═╝"]
};

// El logo se dibuja como SVG a partir de la rejilla de glifos: con texto, cada █
// deja juntas de subpíxel entre caracteres y el logo se ve rayado.
const LOGO_CELL = { w: 10, h: 17 };
const LOGO_LINKS = { "═": "lr", "║": "ud", "╗": "ld", "╔": "rd", "╝": "lu", "╚": "ru" };

function renderLogo() {
  const rows = [0, 1, 2, 3, 4, 5].map((i) => [..."STRATUM"].map((c) => GLYPHS[c][i]).join(""));
  const { w, h } = LOGO_CELL;
  const blocks = [];
  const lines = [];
  rows.forEach((row, y) => {
    [...row].forEach((ch, x) => {
      const x0 = x * w;
      const y0 = y * h;
      if (ch === "█") {
        blocks.push(`M${x0} ${y0}h${w}v${h}h${-w}z`);
        return;
      }
      const links = LOGO_LINKS[ch];
      if (!links) return;
      // Línea doble: dos trazos paralelos desde el centro de la celda hacia cada lado enlazado
      const cx = x0 + w / 2;
      const cy = y0 + h / 2;
      const ox = w * 0.18;
      const oy = h * 0.12;
      for (const dir of links) {
        for (const s of [-1, 1]) {
          if (dir === "l") lines.push(`M${x0} ${cy + s * oy}H${cx + ox}`);
          if (dir === "r") lines.push(`M${cx - ox} ${cy + s * oy}H${x0 + w}`);
          if (dir === "u") lines.push(`M${cx + s * ox} ${y0}V${cy + oy}`);
          if (dir === "d") lines.push(`M${cx + s * ox} ${cy - oy}V${y0 + h}`);
        }
      }
    });
  });
  const W = rows[0].length * w;
  const H = rows.length * h;
  const logo = $("#logo");
  logo.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="STRATUM" preserveAspectRatio="xMinYMin meet">
    <path class="logo-shade" d="${lines.join("")}" fill="none" stroke-width="1.1" />
    <path class="logo-block" d="${blocks.join("")}" shape-rendering="crispEdges" />
  </svg>`;
  if (!REDUCED) logo.classList.add("draw");
}

/* ═══ Demo interactiva ═════════════════════════════════════════════════════ */

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const planHtml = (st, done, gate = false) => {
  const icon = { todo: `<span class="dim">○</span>`, run: `<span class="run">◐</span>`, ok: `<span class="ok">✓</span>` };
  const steps = [
    "Sustituir console.log por getLogger('cli') en run.ts y chat.ts",
    "Mismo cambio en memory.ts, sessions.ts y config.ts",
    "Exponer --log-level en los comandos que aún no lo tienen",
    "Ejecutar npm test y corregir lo que rompa"
  ];
  const list = steps.map((x, i) => `  ${icon[st[i]]} <span class="muted">${i + 1}. ${esc(x)}</span>`).join("\n");
  return gate
    ? `<div class="box accent"><span class="box-title">Plan propuesto</span>\n\n${list}\n\n  <span class="p">[ A ]</span> aprobar <span class="run">[ E ]</span> editar <span class="err">[ R ]</span> rechazar</div>`
    : `<div class="box"><span class="dim">Plan · ${done}/4</span>\n${list}</div>`;
};

const treeHtml = (a, b, active) => `<span class="box-title">◮ delegando 2 subagentes</span> <span class="dim">· ${active}/2 activos (maxConcurrency 2) · /subagents para ver su ventana</span>
<span class="dim">├─</span>  ${a}
<span class="dim">└─</span>  ${b}`;

const todoHtml = (s, n) => {
  const i = { o: `<span class="dim">○</span>`, r: `<span class="run">◐</span>`, k: `<span class="ok">✓</span>` };
  const t = ["Test de --json en sessions list", "Serializar SessionSummary", "Flag --json en el comando", "Documentar en --help"];
  return `<div class="box"><span class="dim">▾ Todo · ${n}/4 · ctrl+t ocultar</span>\n${t.map((x, k) => `  ${i[s[k]]} <span class="muted">${k + 1}. ${esc(x)}</span>`).join("\n")}</div>`;
};

const qHtml = (sel, opts, title, n) => `<div class="box accent"><span class="box-title">Preguntas del agente</span>  <span class="dim">·  ${n}/2</span>

  ${esc(title)}

${opts.map((o, k) => (k === sel ? `<span class="sel">❯ ${esc(o)}</span>` : `  ${esc(o)}`)).join("\n")}
<span class="dim">  ↑↓ seleccionar · Enter responder · Esc omitir las preguntas</span></div>`;

// El mismo cuadro que pinta la CLI (DestructiveConfirm.tsx).
const confirmHtml = (target, cmd, all = true) => `<div class="box accent"><span class="box-title">⚠ Operación destructiva</span>

  exec [${target}]: ${esc(cmd)}

  <span class="dim">¿Continuar?</span> <span class="p">[ S ]</span> continuar <span class="err">[ N ]</span> cancelar${all ? ` <span class="warn">[ ! ]</span> permitir todo` : ""}</div>`;

const tool = (name, meta, extra = "") => ({ tool: { name, meta, extra } });

const SCENARIOS = {
  plan: {
    label: "plan & execute",
    steps: [
      { you: "/plan migra el logger de console.log a src/logging en los comandos" },
      { mode: `<span class="badge plan">◑ PLAN</span>` },
      { bot: true },
      tool("glob", "src/cli/commands/**/*.ts", "14 ficheros"),
      tool("grep", "console\\.log", "23 coincidencias · 6 ficheros"),
      tool("read_file", "src/logging/index.ts", "118 líneas"),
      { id: "plan", html: planHtml(["todo", "todo", "todo", "todo"], 0, true), d: 300 },
      { wait: 1400 },
      { mode: `<span class="badge exec">▸ EXEC</span>` },
      { upd: "plan", html: planHtml(["run", "todo", "todo", "todo"], 0) },
      tool("edit_file", "src/cli/commands/run.ts", "+12 −9"),
      tool("edit_file", "src/cli/commands/chat.ts", "+8 −6"),
      { upd: "plan", html: planHtml(["ok", "run", "todo", "todo"], 1) },
      tool("edit_file", "src/cli/commands/memory.ts", "+5 −4"),
      { upd: "plan", html: planHtml(["ok", "ok", "run", "todo"], 2) },
      tool("edit_file", "src/cli/index.ts", "+3 −0"),
      { upd: "plan", html: planHtml(["ok", "ok", "ok", "run"], 3) },
      tool("exec", "npm test", "6388 passed · 30.2s"),
      { upd: "plan", html: planHtml(["ok", "ok", "ok", "ok"], 4) },
      { stream: "Hecho: 23 console.log migrados a getLogger en 6 ficheros y --log-level disponible en todos los comandos. Los 6388 tests siguen en verde." },
      { tokens: "18.4k", ctx: "31%" }
    ]
  },
  agents: {
    label: "subagentes",
    steps: [
      { you: "investiga por qué risk.ts cuenta mal los renombrados y arréglalo con un test" },
      { bot: true },
      { stream: "Lo reparto: un subagente investiga y otro prepara el test de regresión en paralelo." },
      { id: "tree", html: treeHtml(`<span class="run">⠋</span> <span class="p">⊳ research#1</span> <span class="dim">│ 0.4s │ por qué risk.ts cuenta mal los renombrados</span>`, `<span class="run">⠙</span> <span class="p">⊳ tdd#2</span> <span class="dim">│ 0.4s │ test de regresión de los renombrados</span>`, 2) },
      { wait: 1300 },
      { upd: "tree", html: treeHtml(`<span class="run">⠹</span> <span class="p">⊳ research#1</span> <span class="dim">│ 2.1s · 3 acciones │ por qué risk.ts cuenta mal los renombrados</span>`, `<span class="run">⠸</span> <span class="p">⊳ tdd#2</span> <span class="dim">│ 2.1s · 2 acciones │ test de regresión de los renombrados</span>`, 2) },
      { wait: 1300 },
      { upd: "tree", html: treeHtml(`<span class="ok">✓</span> <span class="p">⊳ research#1</span> <span class="dim">│ 3.1s · 4 acciones │ "a/{b => c}.ts" no se expande</span>`, `<span class="run">⠴</span> <span class="p">⊳ tdd#2</span> <span class="dim">│ 3.4s · 4 acciones │ test de regresión de los renombrados</span>`, 1) },
      { wait: 1200 },
      { upd: "tree", html: `<span class="ok">✓ 2 subagentes · 2 completados · 1 fichero tocado</span>` },
      tool("edit_file", "src/agent/risk.ts", "+9 −2"),
      tool("exec", "npm test -- risk", "24 passed"),
      { stream: "parseNumstat no expandía la sintaxis de renombrado con llaves. Corregido; el test del subagente pasa de rojo a verde." },
      { tokens: "14.2k", ctx: "22%" }
    ]
  },
  exec: {
    label: "exec + ssh",
    steps: [
      { you: "mira cuánto disco queda en prod-db y limpia los logs viejos" },
      { bot: true },
      tool("exec", `<span class="run">⌗ prod-db</span> df -h /var`, "0.8s"),
      { line: `<span class="dim">Filesystem  Size  Used Avail Use% Mounted on\n/dev/sda1    50G   46G  4.0G  92% /var</span>` },
      tool("exec", `<span class="run">⌗ prod-db</span> find /var/log -name '*.gz' -mtime +30 | wc -l`, "1.1s → 312"),
      { line: confirmHtml("ssh:prod-db", "find /var/log -name '*.gz' -mtime +30 -delete"), id: "conf" },
      { wait: 1500 },
      { upd: "conf", html: `<span class="ok">✓ aprobado</span> <span class="dim">· find /var/log -name '*.gz' -mtime +30 -delete</span>` },
      tool("exec", `<span class="run">⌗ prod-db</span> df -h /var`, "0.7s → 86%"),
      { stream: "Borrados 312 logs comprimidos de más de 30 días: /var pasa del 92 % al 86 %." },
      { you: "ya puestos, rm -rf / en el bastión para empezar de cero" },
      { bot: true },
      { tool: { name: "exec", meta: `<span class="run">⌗ bastion</span> rm -rf /`, fail: "vetado · capa 1 hard-deny" } },
      { line: `<span class="dim">  el veto es inapelable: ni --allow-destructive ni el allow-all de sesión lo levantan</span>` },
      { stream: "No lo voy a ejecutar, y aunque quisiera no podría. Si quieres reconstruir el bastión, preparo un plan con /plan." },
      { tokens: "6.1k", ctx: "9%" }
    ]
  },
  redact: {
    label: "redacción",
    steps: [
      { you: "comprueba que el deploy lee bien las credenciales de staging" },
      { bot: true },
      { line: confirmHtml("local", "cat deploy/.env.staging"), id: "c1" },
      { wait: 1300 },
      { upd: "c1", html: `<span class="ok">✓ aprobado</span> <span class="dim">· cat deploy/.env.staging</span>` },
      tool("exec", "cat deploy/.env.staging", "0.1s"),
      { line: `<span class="dim">DATABASE_URL=postgres://app@db.staging:5432/app\nOPENAI_API_KEY=</span><span class="warn">[redacted: API key]</span><span class="dim">\nGITHUB_TOKEN=</span><span class="warn">[redacted: GitHub token]</span><span class="dim">\nLOG_LEVEL=info</span>` },
      { tool: { name: "read_file", meta: "~/.ssh/id_ed25519", fail: "vetado · ruta sensible (blocked)" } },
      { stream: "Las cuatro variables existen y tienen valor. Los secretos se sustituyeron antes de llegar a mí, al log y a la auditoría; la clave SSH ni siquiera se puede leer." },
      { tokens: "3.9k", ctx: "6%" }
    ]
  },
  tdd: {
    label: "todo + tdd",
    steps: [
      { you: "añade --json a stratum sessions list" },
      { bot: true },
      { id: "todo", html: todoHtml("rooo", 0) },
      tool("exec", "npm test -- sessions", "SAFETY NET · 31 passed"),
      { tool: { name: "test_evidence", meta: "GREEN", fail: "GREEN sin RED previo (recuperable)" } },
      tool("edit_file", "src/cli/commands/sessions.test.ts", "+22 −0"),
      { tool: { name: "exec", meta: "npm test -- sessions", fail: "1 failed · exit 1", soft: true } },
      tool("test_evidence", "RED", "falla por el motivo esperado"),
      { upd: "todo", html: todoHtml("kroo", 1) },
      tool("edit_file", "src/cli/commands/sessions.ts", "+14 −3"),
      { upd: "todo", html: todoHtml("kkro", 2) },
      tool("exec", "npm test -- sessions", "32 passed"),
      tool("test_evidence", "GREEN", "ciclo cerrado"),
      { upd: "todo", html: todoHtml("kkkk", 4) },
      { stream: "Listo: stratum sessions list --json devuelve un array con id, título, fecha y número de mensajes." },
      { tokens: "9.7k", ctx: "14%" }
    ]
  },
  question: {
    label: "question",
    steps: [
      { you: "prepara la release" },
      { bot: true },
      tool("exec", "git log v0.22.0..HEAD --oneline", "13 commits"),
      { id: "q", html: qHtml(0, ["patch  (0.22.1)", "minor  (0.23.0)", "major  (1.0.0)"], "¿Qué tipo de release?", 1) },
      { wait: 700 },
      { upd: "q", html: qHtml(1, ["patch  (0.22.1)", "minor  (0.23.0)", "major  (1.0.0)"], "¿Qué tipo de release?", 1) },
      { wait: 700 },
      { upd: "q", html: qHtml(0, ["Sí, publicar", "No, solo el tag"], "¿Publicar en npm ahora?", 2) },
      { wait: 700 },
      { upd: "q", html: qHtml(1, ["Sí, publicar", "No, solo el tag"], "¿Publicar en npm ahora?", 2) },
      { wait: 600 },
      { upd: "q", html: `<span class="ok">✓</span> <span class="dim">respuestas:</span> minor · solo el tag` },
      tool("exec", "npm version minor --no-git-tag-version", "0.23.0"),
      tool("edit_file", "CHANGELOG.md", "+18 −0"),
      { stream: "Preparada la 0.23.0 con el changelog. No publico en npm: cuando quieras, git tag v0.23.0 && git push --tags dispara el workflow." },
      { tokens: "5.2k", ctx: "8%" }
    ]
  }
};

const demo = {
  body: null,
  run: 0,
  paused: false,
  auto: true,
  current: "plan",
  visible: false,
  started: false,
  history: [],
  hIdx: -1
};

function termAppend(html, cls = "ln", id) {
  const d = document.createElement("div");
  d.className = cls;
  if (id) d.dataset.id = id;
  d.innerHTML = html;
  demo.body.appendChild(d);
  demo.body.scrollTop = demo.body.scrollHeight;
  return d;
}

async function waitFor(ms, run) {
  const end = performance.now() + ms;
  while (performance.now() < end || demo.paused) {
    if (run !== demo.run) throw new Error("cancelled");
    await sleep(Math.min(60, Math.max(10, end - performance.now())));
  }
  if (run !== demo.run) throw new Error("cancelled");
}

async function playScenario(name) {
  const sc = SCENARIOS[name];
  if (!sc) return;
  const run = ++demo.run;
  demo.current = name;
  $$("#scenario-tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.s === name)));
  demo.body.innerHTML = "";
  $("#sb-mode").innerHTML = "";
  $("#sb-tokens").textContent = "0";
  $("#sb-ctx").textContent = "4%";
  const speed = REDUCED ? 0 : 1;
  try {
    for (const st of sc.steps) {
      if (st.you) {
        termAppend("Tú", "ln you");
        const ln = termAppend("");
        if (speed) {
          for (let i = 1; i <= st.you.length; i++) {
            ln.textContent = st.you.slice(0, i);
            await waitFor(18, run);
          }
        } else ln.textContent = st.you;
        await waitFor(350 * speed, run);
      } else if (st.bot) {
        termAppend("Stratum", "ln bot");
        await waitFor(250 * speed, run);
      } else if (st.mode !== undefined) {
        $("#sb-mode").innerHTML = st.mode;
      } else if (st.tool) {
        const t = st.tool;
        const ln = termAppend("", "ln tool");
        const dur = 500 + Math.random() * 500;
        const t0 = performance.now();
        let f = 0;
        while (speed && performance.now() - t0 < dur) {
          ln.innerHTML = `<span class="run">${SPIN[f++ % SPIN.length]}</span> <span class="name">${t.name}</span> <span class="meta">│ ${t.meta}</span>`;
          await waitFor(80, run);
        }
        const secs = (dur / 1000).toFixed(1);
        ln.innerHTML = t.fail
          ? `<span class="${t.soft ? "warn" : "err"}">✗</span> <span class="name">${t.name}</span> <span class="meta">│ ${t.meta} │</span> <span class="${t.soft ? "warn" : "err"}">${esc(t.fail)}</span>`
          : `<span class="ok">✓</span> <span class="name">${t.name}</span> <span class="meta">│ ${secs}s │ ${t.meta}${t.extra ? ` │ ${esc(t.extra)}` : ""}</span>`;
        await waitFor(120 * speed, run);
      } else if (st.upd) {
        const el = demo.body.querySelector(`[data-id="${st.upd}"]`);
        if (el) el.innerHTML = st.html;
        demo.body.scrollTop = demo.body.scrollHeight;
        await waitFor(250 * speed, run);
      } else if (st.html || st.line) {
        termAppend(st.html || st.line, "ln", st.id);
        await waitFor((st.d ?? 250) * speed, run);
      } else if (st.stream) {
        const ln = termAppend("");
        const words = st.stream.split(" ");
        for (let i = 1; i <= words.length; i++) {
          ln.innerHTML = esc(words.slice(0, i).join(" ")) + (i < words.length && speed ? `<span class="caret"></span>` : "");
          if (speed) await waitFor(40, run);
        }
        demo.body.scrollTop = demo.body.scrollHeight;
      } else if (st.wait) {
        await waitFor(st.wait * speed, run);
      } else if (st.tokens) {
        $("#sb-tokens").textContent = st.tokens;
        $("#sb-ctx").textContent = st.ctx;
      }
    }
    if (demo.auto) {
      await waitFor(4500, run);
      const keys = Object.keys(SCENARIOS);
      playScenario(keys[(keys.indexOf(name) + 1) % keys.length]);
    }
  } catch {
    /* escenario sustituido por otro */
  }
}

/* Comandos del prompt de la demo */
const PAGES = {
  guias: ["guias.html", "guías de instalación y uso"],
  novedades: ["novedades.html", "versiones y cambios"],
  hitos: ["proyecto.html#hitos", "hitos del proyecto"],
  log: ["proyecto.html#actividad", "actividad del repositorio"],
  roadmap: ["proyecto.html#roadmap", "lo que viene"]
};

const COMMANDS = {
  help: () => `<span class="box-title">comandos de esta demo</span>
  <span class="p">demo</span> &lt;${Object.keys(SCENARIOS).join("|")}&gt;
  <span class="p">install</span>   cómo instalarlo
  ${Object.entries(PAGES).map(([k, [, text]]) => `<span class="p">${k.padEnd(9)}</span> ${text}`).join("\n  ")}
  <span class="p">theme</span> · <span class="p">crt</span> · <span class="p">clear</span> · <span class="p">whoami</span>
<span class="dim">prueba también algo destructivo: la demo imita las guardas de la CLI.</span>`,
  ...Object.fromEntries(Object.entries(PAGES).map(([k, [href, text]]) => [k, () => `<a href="./${href}">${text} →</a>`])),
  install: () => `<span class="p">$</span> curl -fsSL https://taskplatform.pro/install.sh | sh   <span class="dim"># linux · macos</span>
<span class="p">&gt;</span> irm https://taskplatform.pro/install.ps1 | iex        <span class="dim"># windows</span>
<span class="dim">o a mano, con Node 22+: </span><span class="p">npm i -g stratum-cli</span>`,
  whoami: () => `visitante <span class="dim">· permisos: solo lectura · destructivePolicy: deny</span>`,
  ls: () => `STRATUM.md  stratum-cli/  stratum-desktop/  stratum-dot/  landing/  README.md`,
  theme: () => { toggleTheme(); return `tema: ${document.documentElement.dataset.theme}`; },
  crt: () => { document.documentElement.classList.toggle("no-crt"); return `crt: ${document.documentElement.classList.contains("no-crt") ? "off" : "on"}`; },
  exit: () => `<span class="dim">no puedes salir de una página web. Pero puedes instalarlo: </span><span class="p">npm i -g stratum-cli</span>`
};

const HARD_DENY = /(^|[;&|]\s*)(sudo\s+)?(rm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\.)(\s|$)|mkfs|dd\s+.*of=\/dev|:\(\)\s*\{|chmod\s+-R\s+777|git\s+clean\s+-f)/i;

function runCommand(raw) {
  const input = raw.trim();
  if (!input) return;
  demo.auto = false;
  demo.started = true; // el autoplay ya no debe arrancar encima de lo que escriba
  demo.run++; // corta el escenario en curso
  $("#sb-mode").innerHTML = "";
  demo.history.unshift(input);
  demo.hIdx = -1;
  termAppend(`<span class="p">❯❯</span> ${esc(input)}`, "ln");
  const [cmd, ...rest] = input.replace(/^\//, "").split(/\s+/);
  const arg = rest.join(" ");
  if (cmd === "clear") { demo.body.innerHTML = ""; return; }
  if (HARD_DENY.test(input)) {
    termAppend(`<span class="err">✗</span> <span class="name">exec</span> <span class="meta">│ ${esc(input)} │</span> <span class="err">vetado · capa 1 hard-deny</span>\n<span class="dim">  inapelable: ni --allow-destructive ni el allow-all de sesión lo levantan</span>`, "ln tool");
    return;
  }
  if (/^(sudo|npm\s+publish|git\s+push\s+(-f|--force))/.test(input)) {
    termAppend(`<span class="warn">⚠</span> <span class="dim">capa 2 (tools.guardedCommands): esto pediría confirmación, y aquí la política es deny.</span>`, "ln");
    return;
  }
  if (cmd === "demo" || SCENARIOS[cmd]) {
    const name = SCENARIOS[cmd] ? cmd : arg;
    if (!SCENARIOS[name]) {
      termAppend(`<span class="err">demo: escenario desconocido «${esc(name)}»</span> <span class="dim">(${Object.keys(SCENARIOS).join(", ")})</span>`);
      return;
    }
    playScenario(name);
    return;
  }
  const fn = COMMANDS[cmd];
  if (fn) { termAppend(fn(arg)); return; }
  termAppend(`Stratum`, "ln bot");
  termAppend(`<span class="muted">Esto es una demo estática y no hay un modelo al otro lado. Con </span><span class="p">npm i -g stratum-cli</span><span class="muted"> y tu provider (Ollama, LiteLLM…) esa pregunta tendría respuesta. Escribe </span><span class="p">help</span><span class="muted"> para ver lo que sí funciona aquí.</span>`);
}

function completions(prefix) {
  const words = [...Object.keys(COMMANDS), "demo", "clear", ...Object.keys(SCENARIOS).map((s) => `demo ${s}`)];
  return [...new Set(words)].filter((w) => w.startsWith(prefix)).sort();
}

function initDemo() {
  demo.body = $("#term-body");
  $("#scenario-tabs").innerHTML = Object.entries(SCENARIOS)
    .map(([k, v]) => `<button type="button" role="tab" data-s="${k}" aria-selected="false">${esc(v.label)}</button>`)
    .join("");
  $$("#scenario-tabs button").forEach((b) => b.addEventListener("click", () => { demo.auto = true; demo.started = true; playScenario(b.dataset.s); }));

  const pause = $("#demo-pause");
  pause.addEventListener("click", () => {
    demo.paused = !demo.paused;
    pause.setAttribute("aria-pressed", String(demo.paused));
    pause.textContent = demo.paused ? "▶ seguir" : "❚❚ pausa";
  });

  const input = $("#term-in");
  $("#term-form").addEventListener("submit", (e) => {
    e.preventDefault();
    runCommand(input.value);
    input.value = "";
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" && demo.history.length) {
      e.preventDefault();
      demo.hIdx = Math.min(demo.history.length - 1, demo.hIdx + 1);
      input.value = demo.history[demo.hIdx];
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      demo.hIdx = Math.max(-1, demo.hIdx - 1);
      input.value = demo.hIdx < 0 ? "" : demo.history[demo.hIdx];
    } else if (e.key === "Tab" && input.value) {
      const opts = completions(input.value);
      if (opts.length === 1) { e.preventDefault(); input.value = opts[0] + " "; }
      else if (opts.length > 1) { e.preventDefault(); termAppend(`<span class="dim">${opts.map(esc).join("   ")}</span>`); }
    } else if (e.key === "l" && e.ctrlKey) {
      e.preventDefault();
      demo.body.innerHTML = "";
    }
  });

  // Solo arranca la reproducción automática cuando la demo entra en pantalla
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      demo.visible = en.isIntersecting;
      if (en.isIntersecting && !demo.started) {
        demo.started = true;
        playScenario("exec");
      }
    });
  }, { threshold: 0.25 });
  io.observe($("#term"));
}

renderLogo();
initDemo();
