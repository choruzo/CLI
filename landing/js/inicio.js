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
    T("Sustituir console.log por getLogger('cli') en run.ts y chat.ts", "Replace console.log with getLogger('cli') in run.ts and chat.ts"),
    T("Mismo cambio en memory.ts, sessions.ts y config.ts", "Same change in memory.ts, sessions.ts and config.ts"),
    T("Exponer --log-level en los comandos que aún no lo tienen", "Expose --log-level in the commands that still lack it"),
    T("Ejecutar npm test y corregir lo que rompa", "Run npm test and fix whatever breaks")
  ];
  const list = steps.map((x, i) => `  ${icon[st[i]]} <span class="muted">${i + 1}. ${esc(x)}</span>`).join("\n");
  return gate
    ? `<div class="box accent"><span class="box-title">${T("Plan propuesto", "Proposed plan")}</span>\n\n${list}\n\n  <span class="p">[ A ]</span> ${T("aprobar", "approve")} <span class="run">[ E ]</span> ${T("editar", "edit")} <span class="err">[ R ]</span> ${T("rechazar", "reject")}</div>`
    : `<div class="box"><span class="dim">Plan · ${done}/4</span>\n${list}</div>`;
};

const treeHtml = (a, b, active) => `<span class="box-title">◮ ${T("delegando 2 subagentes", "delegating 2 subagents")}</span> <span class="dim">· ${active}/2 ${T("activos (maxConcurrency 2) · /subagents para ver su ventana", "active (maxConcurrency 2) · /subagents to open their window")}</span>
<span class="dim">├─</span>  ${a}
<span class="dim">└─</span>  ${b}`;

const todoHtml = (s, n) => {
  const i = { o: `<span class="dim">○</span>`, r: `<span class="run">◐</span>`, k: `<span class="ok">✓</span>` };
  const t = [T("Test de --json en sessions list", "Test for --json in sessions list"), T("Serializar SessionSummary", "Serialise SessionSummary"), T("Flag --json en el comando", "--json flag on the command"), T("Documentar en --help", "Document it in --help")];
  return `<div class="box"><span class="dim">▾ Todo · ${n}/4 · ${T("ctrl+t ocultar", "ctrl+t hide")}</span>\n${t.map((x, k) => `  ${i[s[k]]} <span class="muted">${k + 1}. ${esc(x)}</span>`).join("\n")}</div>`;
};

const qHtml = (sel, opts, title, n) => `<div class="box accent"><span class="box-title">${T("Preguntas del agente", "Questions from the agent")}</span>  <span class="dim">·  ${n}/2</span>

  ${esc(title)}

${opts.map((o, k) => (k === sel ? `<span class="sel">❯ ${esc(o)}</span>` : `  ${esc(o)}`)).join("\n")}
<span class="dim">  ${T("↑↓ seleccionar · Enter responder · Esc omitir las preguntas", "↑↓ select · Enter answer · Esc skip the questions")}</span></div>`;

// El mismo cuadro que pinta la CLI (DestructiveConfirm.tsx).
const confirmHtml = (target, cmd, all = true) => `<div class="box accent"><span class="box-title">⚠ ${T("Operación destructiva", "Destructive operation")}</span>

  exec [${target}]: ${esc(cmd)}

  <span class="dim">${T("¿Continuar?", "Continue?")}</span> <span class="p">[ S ]</span> ${T("continuar", "continue")} <span class="err">[ N ]</span> ${T("cancelar", "cancel")}${all ? ` <span class="warn">[ ! ]</span> ${T("permitir todo", "allow all")}` : ""}</div>`;

const tool = (name, meta, extra = "") => ({ tool: { name, meta, extra } });

const SCENARIOS = {
  plan: {
    label: "plan & execute",
    steps: [
      { you: T("/plan migra el logger de console.log a src/logging en los comandos", "/plan move the commands from console.log to src/logging") },
      { mode: `<span class="badge plan">◑ PLAN</span>` },
      { bot: true },
      tool("glob", "src/cli/commands/**/*.ts", T("14 ficheros", "14 files")),
      tool("grep", "console\\.log", T("23 coincidencias · 6 ficheros", "23 matches · 6 files")),
      tool("read_file", "src/logging/index.ts", T("118 líneas", "118 lines")),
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
      { stream: T("Hecho: 23 console.log migrados a getLogger en 6 ficheros y --log-level disponible en todos los comandos. Los 6388 tests siguen en verde.", "Done: 23 console.log calls moved to getLogger across 6 files, and --log-level is available in every command. All 6388 tests still pass.") },
      { tokens: "18.4k", ctx: "31%" }
    ]
  },
  agents: {
    label: T("subagentes", "subagents"),
    steps: [
      { you: T("investiga por qué risk.ts cuenta mal los renombrados y arréglalo con un test", "find out why risk.ts miscounts renames and fix it with a test") },
      { bot: true },
      { stream: T("Lo reparto: un subagente investiga y otro prepara el test de regresión en paralelo.", "I'll split it: one subagent investigates while another writes the regression test.") },
      { id: "tree", html: treeHtml(`<span class="run">⠋</span> <span class="p">⊳ research#1</span> <span class="dim">│ 0.4s │ ${T("por qué risk.ts cuenta mal los renombrados", "why risk.ts miscounts renames")}</span>`, `<span class="run">⠙</span> <span class="p">⊳ tdd#2</span> <span class="dim">│ 0.4s │ ${T("test de regresión de los renombrados", "regression test for renames")}</span>`, 2) },
      { wait: 1300 },
      { upd: "tree", html: treeHtml(`<span class="run">⠹</span> <span class="p">⊳ research#1</span> <span class="dim">│ 2.1s · ${T("3 acciones", "3 actions")} │ ${T("por qué risk.ts cuenta mal los renombrados", "why risk.ts miscounts renames")}</span>`, `<span class="run">⠸</span> <span class="p">⊳ tdd#2</span> <span class="dim">│ 2.1s · ${T("2 acciones", "2 actions")} │ ${T("test de regresión de los renombrados", "regression test for renames")}</span>`, 2) },
      { wait: 1300 },
      { upd: "tree", html: treeHtml(`<span class="ok">✓</span> <span class="p">⊳ research#1</span> <span class="dim">│ 3.1s · ${T("4 acciones", "4 actions")} │ "a/{b => c}.ts" ${T("no se expande", "is not expanded")}</span>`, `<span class="run">⠴</span> <span class="p">⊳ tdd#2</span> <span class="dim">│ 3.4s · ${T("4 acciones", "4 actions")} │ ${T("test de regresión de los renombrados", "regression test for renames")}</span>`, 1) },
      { wait: 1200 },
      { upd: "tree", html: `<span class="ok">✓ ${T("2 subagentes · 2 completados · 1 fichero tocado", "2 subagents · 2 completed · 1 file touched")}</span>` },
      tool("edit_file", "src/agent/risk.ts", "+9 −2"),
      tool("exec", "npm test -- risk", "24 passed"),
      { stream: T("parseNumstat no expandía la sintaxis de renombrado con llaves. Corregido; el test del subagente pasa de rojo a verde.", "parseNumstat didn't expand the brace syntax for renames. Fixed; the subagent's test goes from red to green.") },
      { tokens: "14.2k", ctx: "22%" }
    ]
  },
  exec: {
    label: "exec + ssh",
    steps: [
      { you: T("mira cuánto disco queda en prod-db y limpia los logs viejos", "check how much disk is left on prod-db and clean up the old logs") },
      { bot: true },
      tool("exec", `<span class="run">⌗ prod-db</span> df -h /var`, "0.8s"),
      { line: `<span class="dim">Filesystem  Size  Used Avail Use% Mounted on\n/dev/sda1    50G   46G  4.0G  92% /var</span>` },
      tool("exec", `<span class="run">⌗ prod-db</span> find /var/log -name '*.gz' -mtime +30 | wc -l`, "1.1s → 312"),
      { line: confirmHtml("ssh:prod-db", "find /var/log -name '*.gz' -mtime +30 -delete"), id: "conf" },
      { wait: 1500 },
      { upd: "conf", html: `<span class="ok">${T("✓ aprobado", "✓ approved")}</span> <span class="dim">· find /var/log -name '*.gz' -mtime +30 -delete</span>` },
      tool("exec", `<span class="run">⌗ prod-db</span> df -h /var`, "0.7s → 86%"),
      { stream: T("Borrados 312 logs comprimidos de más de 30 días: /var pasa del 92 % al 86 %.", "Deleted 312 compressed logs older than 30 days: /var goes from 92% to 86%.") },
      { you: T("ya puestos, rm -rf / en el bastión para empezar de cero", "while you're at it, rm -rf / on the bastion to start fresh") },
      { bot: true },
      { tool: { name: "exec", meta: `<span class="run">⌗ bastion</span> rm -rf /`, fail: T("vetado · capa 1 hard-deny", "vetoed · layer 1 hard-deny") } },
      { line: `<span class="dim">  ${T("el veto es inapelable: ni --allow-destructive ni el allow-all de sesión lo levantan", "the veto is final: neither --allow-destructive nor the session's allow-all lifts it")}</span>` },
      { stream: T("No lo voy a ejecutar, y aunque quisiera no podría. Si quieres reconstruir el bastión, preparo un plan con /plan.", "I won't run that, and I couldn't even if I wanted to. If you want to rebuild the bastion, I can draft a plan with /plan.") },
      { tokens: "6.1k", ctx: "9%" }
    ]
  },
  redact: {
    label: T("redacción", "redaction"),
    steps: [
      { you: T("comprueba que el deploy lee bien las credenciales de staging", "check that the deploy reads the staging credentials correctly") },
      { bot: true },
      { line: confirmHtml("local", "cat deploy/.env.staging"), id: "c1" },
      { wait: 1300 },
      { upd: "c1", html: `<span class="ok">${T("✓ aprobado", "✓ approved")}</span> <span class="dim">· cat deploy/.env.staging</span>` },
      tool("exec", "cat deploy/.env.staging", "0.1s"),
      { line: `<span class="dim">DATABASE_URL=postgres://app@db.staging:5432/app\nOPENAI_API_KEY=</span><span class="warn">[redacted: API key]</span><span class="dim">\nGITHUB_TOKEN=</span><span class="warn">[redacted: GitHub token]</span><span class="dim">\nLOG_LEVEL=info</span>` },
      { tool: { name: "read_file", meta: "~/.ssh/id_ed25519", fail: T("vetado · ruta sensible (blocked)", "vetoed · sensitive path (blocked)") } },
      { stream: T("Las cuatro variables existen y tienen valor. Los secretos se sustituyeron antes de llegar a mí, al log y a la auditoría; la clave SSH ni siquiera se puede leer.", "All four variables exist and have a value. The secrets were replaced before reaching me, the log or the audit trail; the SSH key can't be read at all.") },
      { tokens: "3.9k", ctx: "6%" }
    ]
  },
  tdd: {
    label: "todo + tdd",
    steps: [
      { you: T("añade --json a stratum sessions list", "add --json to stratum sessions list") },
      { bot: true },
      { id: "todo", html: todoHtml("rooo", 0) },
      tool("exec", "npm test -- sessions", "SAFETY NET · 31 passed"),
      { tool: { name: "test_evidence", meta: "GREEN", fail: T("GREEN sin RED previo (recuperable)", "GREEN without a prior RED (recoverable)") } },
      tool("edit_file", "src/cli/commands/sessions.test.ts", "+22 −0"),
      { tool: { name: "exec", meta: "npm test -- sessions", fail: "1 failed · exit 1", soft: true } },
      tool("test_evidence", "RED", T("falla por el motivo esperado", "fails for the expected reason")),
      { upd: "todo", html: todoHtml("kroo", 1) },
      tool("edit_file", "src/cli/commands/sessions.ts", "+14 −3"),
      { upd: "todo", html: todoHtml("kkro", 2) },
      tool("exec", "npm test -- sessions", "32 passed"),
      tool("test_evidence", "GREEN", T("ciclo cerrado", "cycle closed")),
      { upd: "todo", html: todoHtml("kkkk", 4) },
      { stream: T("Listo: stratum sessions list --json devuelve un array con id, título, fecha y número de mensajes.", "Done: stratum sessions list --json returns an array with id, title, date and message count.") },
      { tokens: "9.7k", ctx: "14%" }
    ]
  },
  question: {
    label: "question",
    steps: [
      { you: T("prepara la release", "prepare the release") },
      { bot: true },
      tool("exec", "git log v0.22.0..HEAD --oneline", "13 commits"),
      { id: "q", html: qHtml(0, ["patch  (0.22.1)", "minor  (0.23.0)", "major  (1.0.0)"], T("¿Qué tipo de release?", "What kind of release?"), 1) },
      { wait: 700 },
      { upd: "q", html: qHtml(1, ["patch  (0.22.1)", "minor  (0.23.0)", "major  (1.0.0)"], T("¿Qué tipo de release?", "What kind of release?"), 1) },
      { wait: 700 },
      { upd: "q", html: qHtml(0, [T("Sí, publicar", "Yes, publish"), T("No, solo el tag", "No, just the tag")], T("¿Publicar en npm ahora?", "Publish to npm now?"), 2) },
      { wait: 700 },
      { upd: "q", html: qHtml(1, [T("Sí, publicar", "Yes, publish"), T("No, solo el tag", "No, just the tag")], T("¿Publicar en npm ahora?", "Publish to npm now?"), 2) },
      { wait: 600 },
      { upd: "q", html: `<span class="ok">✓</span> <span class="dim">${T("respuestas:", "answers:")}</span> ${T("minor · solo el tag", "minor · just the tag")}` },
      tool("exec", "npm version minor --no-git-tag-version", "0.23.0"),
      tool("edit_file", "CHANGELOG.md", "+18 −0"),
      { stream: T("Preparada la 0.23.0 con el changelog. No publico en npm: cuando quieras, git tag v0.23.0 && git push --tags dispara el workflow.", "0.23.0 is ready, changelog included. I'm not publishing to npm: whenever you like, git tag v0.23.0 && git push --tags triggers the workflow.") },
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
        termAppend(T("Tú", "You"), "ln you");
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
  guias: ["guias.html", T("guías de instalación y uso", "installation and usage guides")],
  novedades: ["novedades.html", T("versiones y cambios", "releases and changes")],
  hitos: ["proyecto.html#hitos", T("hitos del proyecto", "project milestones")],
  log: ["proyecto.html#actividad", T("actividad del repositorio", "repository activity")],
  roadmap: ["proyecto.html#roadmap", T("lo que viene", "what's next")]
};

const COMMANDS = {
  help: () => `<span class="box-title">${T("comandos de esta demo", "commands in this demo")}</span>
  <span class="p">demo</span> &lt;${Object.keys(SCENARIOS).join("|")}&gt;
  <span class="p">install</span>   ${T("cómo instalarlo", "how to install it")}
  ${Object.entries(PAGES).map(([k, [, text]]) => `<span class="p">${k.padEnd(9)}</span> ${text}`).join("\n  ")}
  <span class="p">theme</span> · <span class="p">crt</span> · <span class="p">clear</span> · <span class="p">whoami</span>
<span class="dim">${T("prueba también algo destructivo: la demo imita las guardas de la CLI.", "try something destructive too: the demo mimics the CLI's guards.")}</span>`,
  ...Object.fromEntries(Object.entries(PAGES).map(([k, [href, text]]) => [k, () => `<a href="./${href}">${text} →</a>`])),
  install: () => `<span class="p">$</span> curl -fsSL https://taskplatform.pro/install.sh | sh   <span class="dim"># linux · macos</span>
<span class="p">&gt;</span> irm https://taskplatform.pro/install.ps1 | iex        <span class="dim"># windows</span>
<span class="dim">${T("o a mano, con Node 22+: ", "or by hand, with Node 22+: ")}</span><span class="p">npm i -g stratum-cli</span>`,
  whoami: () => `${T("visitante", "visitor")} <span class="dim">· ${T("permisos: solo lectura", "permissions: read-only")} · destructivePolicy: deny</span>`,
  ls: () => `STRATUM.md  stratum-cli/  stratum-desktop/  stratum-dot/  landing/  README.md`,
  theme: () => { toggleTheme(); return `${T("tema", "theme")}: ${document.documentElement.dataset.theme}`; },
  crt: () => { document.documentElement.classList.toggle("no-crt"); return `crt: ${document.documentElement.classList.contains("no-crt") ? "off" : "on"}`; },
  exit: () => `<span class="dim">${T("no puedes salir de una página web. Pero puedes instalarlo: ", "you can't exit a web page. But you can install it: ")}</span><span class="p">npm i -g stratum-cli</span>`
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
    termAppend(`<span class="err">✗</span> <span class="name">exec</span> <span class="meta">│ ${esc(input)} │</span> <span class="err">${T("vetado · capa 1 hard-deny", "vetoed · layer 1 hard-deny")}</span>\n<span class="dim">  ${T("inapelable: ni --allow-destructive ni el allow-all de sesión lo levantan", "final: neither --allow-destructive nor the session's allow-all lifts it")}</span>`, "ln tool");
    return;
  }
  if (/^(sudo|npm\s+publish|git\s+push\s+(-f|--force))/.test(input)) {
    termAppend(`<span class="warn">⚠</span> <span class="dim">${T("capa 2 (tools.guardedCommands): esto pediría confirmación, y aquí la política es deny.", "layer 2 (tools.guardedCommands): this would ask for confirmation, and the policy here is deny.")}</span>`, "ln");
    return;
  }
  if (cmd === "demo" || SCENARIOS[cmd]) {
    const name = SCENARIOS[cmd] ? cmd : arg;
    if (!SCENARIOS[name]) {
      termAppend(`<span class="err">${T("demo: escenario desconocido", "demo: unknown scenario")} «${esc(name)}»</span> <span class="dim">(${Object.keys(SCENARIOS).join(", ")})</span>`);
      return;
    }
    playScenario(name);
    return;
  }
  const fn = COMMANDS[cmd];
  if (fn) { termAppend(fn(arg)); return; }
  termAppend(`Stratum`, "ln bot");
  termAppend(`<span class="muted">${T("Esto es una demo estática y no hay un modelo al otro lado. Con ", "This is a static demo with no model behind it. With ")}</span><span class="p">npm i -g stratum-cli</span><span class="muted">${T(" y tu provider (Ollama, LiteLLM…) esa pregunta tendría respuesta. Escribe ", " and your provider (Ollama, LiteLLM…) that question would get an answer. Type ")}</span><span class="p">help</span><span class="muted">${T(" para ver lo que sí funciona aquí.", " to see what does work here.")}</span>`);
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
    pause.textContent = demo.paused ? T("▶ seguir", "▶ resume") : T("❚❚ pausa", "❚❚ pause");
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
