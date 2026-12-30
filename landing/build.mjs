// Genera la web en landing/dist a partir de src/. Sin dependencias:
//
//   node landing/build.mjs
//
// - src/pages/<página>.html  → dist/<página>.html
// - src/guias/<slug>.html    → dist/guias/<slug>.html (el catálogo está en guias.mjs)
//
// Cada fuente empieza con un comentario JSON con sus datos y sigue con el cuerpo.
// Marcas admitidas: {{root}} (ruta a la raíz), {{cli}}, {{desktop}}, {{dot}} (versiones),
// {{fecha}} y {{resumen}} (última versión), {{guias}} y {{tareas}} (índice de guías).
// 404.html es imprescindible: sin ella, Pages responde a un fichero que falta con la
// portada y un 200, y el navegador la guarda como si fuera el script.
// El build falla si queda una marca sin resolver o un enlace interno roto.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GUIDES, TASKS } from "./guias.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, "dist");
const read = (...p) => fs.readFileSync(path.join(HERE, ...p), "utf8").replaceAll("\r\n", "\n");

// Lo único que hay que tocar aquí al publicar una versión.
const RELEASE = {
  cli: "0.22.0",
  desktop: "0.14.0",
  dot: "0.6.0",
  fecha: "27 de diciembre de 2026",
  resumen: "El chat abre más rápido."
};

const STATIC = ["styles.css", "js", "assets", "data", "_headers"];

const NAV = [
  ["inicio", "index.html", "inicio"],
  ["cli", "cli.html", "cli"],
  ["desktop", "desktop.html", "desktop"],
  ["dot", "dot.html", "dot β"],
  ["guias", "guias.html", "guías"],
  ["novedades", "novedades.html", "novedades"],
  ["proyecto", "proyecto.html", "proyecto"]
];

const ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%230a0a0b'/%3E%3Cpath d='M8 10l6 6-6 6' stroke='%23F59E0B' stroke-width='3' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3Cpath d='M16 22h8' stroke='%23F59E0B' stroke-width='3' stroke-linecap='round'/%3E%3C/svg%3E";

const attr = (s) => s.replace(/<[^>]+>/g, "").replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const SOON = `<span class="pre-tag">próxima versión</span>`;

// Cloudflare sirve CSS y JS con max-age: la versión en la URL es un hash del
// contenido, así que solo cambia cuando cambian los ficheros (o este build).
const hash = createHash("sha1");
for (const f of ["build.mjs", "styles.css", ...fs.readdirSync(path.join(HERE, "js")).sort().map((f) => `js/${f}`), "data/commits-data.js"]) hash.update(read(f));
const VERSION = hash.digest("hex").slice(0, 10);

function parse(file) {
  const m = read(file).match(/^<!--(\{[\s\S]*?\})-->\n([\s\S]*)$/);
  if (!m) throw new Error(`${file}: falta el comentario JSON inicial.`);
  return { ...JSON.parse(m[1]), body: m[2] };
}

function layout({ page, root, title, description, scripts = [], body }) {
  const nav = NAV.map(([id, href, label], i) =>
    `<li><a href="${root}${href}"${id === page ? ' class="active" aria-current="page"' : ""}>${i}:${label}</a></li>`).join("\n        ");
  const js = ["js/base.js", ...scripts].map((s) => `<script src="${root}${s}?v=${VERSION}" defer></script>`).join("\n    ");
  return `<!doctype html>
<html lang="es" data-theme="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <meta name="description" content="${attr(description)}" />
    <meta name="theme-color" content="#0a0a0b" />
    <link rel="icon" href="${ICON}" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,400;0,500;0,700;0,800;1,400&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="${root}styles.css?v=${VERSION}" />
  </head>
  <body data-page="${page}">
    <a class="skip" href="#main">Saltar al contenido</a>
    <div class="crt" aria-hidden="true"></div>
    <nav class="tmux" aria-label="Navegación principal">
      <a class="tmux-session" href="${root}index.html">[stratum]</a>
      <ul class="tmux-windows" role="list">
        ${nav}
      </ul>
      <div class="tmux-right">
        <button class="tbtn" id="theme-toggle" type="button" aria-label="Cambiar tema claro u oscuro">◐ tema</button>
      </div>
    </nav>

${body}
    <footer class="footer">
      <div class="wrap">
        <div><span class="p">❯</span> exit <span class="dim">· Apache-2.0 · hecho con Stratum y mucho café</span></div>
        <div class="footer-links">
          <a href="${root}guias.html">guías</a>
          <a href="${root}novedades.html">novedades</a>
          <a href="${root}control.html">evaluación y guardas</a>
          <a href="https://github.com/choruzo/CLI" target="_blank" rel="noreferrer">github ↗</a>
          <a href="https://www.npmjs.com/package/stratum-cli" target="_blank" rel="noreferrer">npm ↗</a>
        </div>
      </div>
    </footer>
    <div class="toast" id="toast" role="status" aria-live="polite"></div>
    ${js}
  </body>
</html>
`;
}

// En las guías, un bloque ```título … ``` es código literal: se escapa aquí.
const code = (s) => s.replace(/^```(.*)\n([\s\S]*?)\n```$/gm, (_, name, text) =>
  `<div class="code"><div class="fn">${name}</div><pre><code>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</code></pre></div>`);

function guideIndex() {
  return GUIDES.map((g) => `<section>
        <h2>${g.title}</h2>
        ${g.items.map((it) => {
          const heads = [...read("src/guias", `${it.slug}.html`).matchAll(/<h2[^>]*>(.*?)<\/h2>/g)].map((m) => m[1]).join(" ");
          const find = attr([it.title, it.text, it.find ?? "", g.title, heads].join(" "));
          return `<a href="./guias/${it.slug}.html" data-find="${find}"><b>${it.title}${it.soon ? ` ${SOON}` : ""}</b><span>${it.text}</span></a>`;
        }).join("\n        ")}
      </section>`).join("\n      ");
}

const taskList = () => TASKS.map((t) =>
  `<a class="row" href="./guias/${t.slug}.html"><b>${t.title}</b><span>${t.text}</span><i aria-hidden="true">→</i></a>`).join("\n        ");

function guideBody(guide, group, prev, next, body) {
  const side = GUIDES.map((g) => `<div class="toc-group"><span class="toc-h">${g.title.toLowerCase()}</span>${g.items.map((it) =>
    `<a href="./${it.slug}.html"${it === guide ? ' class="active" aria-current="page"' : ""}>${it.short}</a>`).join("")}</div>`).join("\n        ");
  const heads = [...body.matchAll(/<h2 id="([^"]+)"[^>]*>(.*?)<\/h2>/g)];
  const near = (it, label) => it ? `<a href="./${it.slug}.html"><small>${label}</small>${it.title}</a>` : "<span></span>";
  return `    <div class="guide">
      <nav class="toc toc-all" aria-label="Todas las guías">
        ${side}
      </nav>
      <main id="main" class="doc article">
        <p class="crumb"><a href="../guias.html">guías</a> / ${group.title.toLowerCase()}</p>
        <h1>${guide.title}</h1>
${body}
        <nav class="near" aria-label="Más guías">${near(prev, "← anterior")}${near(next, "siguiente →")}</nav>
      </main>
      <nav class="toc toc-page" aria-label="En esta guía">
        <div class="toc-group"><span class="toc-h">en esta guía</span>${heads.map((h) => `<a href="#${h[1]}">${h[2].replace(/<[^>]+>/g, "").replace(/^\d+\. /, "")}</a>`).join("")}</div>
      </nav>
    </div>
`;
}

function fill(html, root) {
  const vars = { ...RELEASE, root };
  const out = html
    .replace("{{guias}}", () => guideIndex())
    .replace("{{tareas}}", () => taskList())
    .replace(/\{\{(\w+)\}\}/g, (all, k) => vars[k] ?? all);
  const left = out.match(/\{\{\w+\}\}/);
  if (left) throw new Error(`Marca sin resolver: ${left[0]}`);
  return out;
}

/* ─── Generar ──────────────────────────────────────────────────── */

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(path.join(DIST, "guias"), { recursive: true });
for (const f of STATIC) fs.cpSync(path.join(HERE, f), path.join(DIST, f), { recursive: true });

const pages = new Map();
for (const f of fs.readdirSync(path.join(HERE, "src/pages"))) {
  const src = parse(`src/pages/${f}`);
  pages.set(f, fill(layout({ root: "./", ...src }), src.root ?? "./"));
}
const flat = GUIDES.flatMap((g) => g.items.map((it) => ({ it, g })));
flat.forEach(({ it, g }, i) => {
  const src = parse(`src/guias/${it.slug}.html`);
  const body = guideBody(it, g, flat[i - 1]?.it, flat[i + 1]?.it, code(src.body));
  pages.set(`guias/${it.slug}.html`, fill(layout({ page: "guias", root: "../", title: `${it.title} · Stratum`, description: src.description, body }), "../"));
});
for (const [name, html] of pages) fs.writeFileSync(path.join(DIST, name), html);

/* ─── Comprobar enlaces internos y anclas ──────────────────────── */

const broken = [];
const ids = (html) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
function check(from, href) {
  const [file, anchor] = href.split("#");
  const target = file ? path.posix.normalize(path.posix.join(path.posix.dirname(from), file.split("?")[0])) : from;
  if (!pages.has(target)) {
    if (!fs.existsSync(path.join(DIST, target))) broken.push(`${from} → ${href}`);
  } else if (anchor && !ids(pages.get(target)).has(anchor)) broken.push(`${from} → ${href} (falta el ancla)`);
}
for (const [name, html] of pages) {
  const seen = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dup = seen.find((id, i) => seen.indexOf(id) !== i);
  if (dup) broken.push(`${name}: id repetido «${dup}»`);
  for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) if (!/^(https?:|data:|mailto:)/.test(m[1])) check(name, m[1]);
}
for (const m of read("js/proyecto.js").matchAll(/href: "(\.\/[^"]+)"/g)) check("novedades.html", m[1]);
for (const m of read("js/base.js").matchAll(/"((?:guias\/)?[\w-]+\.html(?:#[\w-]+)?)"/g)) check("index.html", m[1]);
if (broken.length) {
  console.error(`Enlaces rotos:\n  ${broken.join("\n  ")}`);
  process.exit(1);
}

console.log(`${pages.size} páginas en landing/dist (?v=${VERSION}).`);
