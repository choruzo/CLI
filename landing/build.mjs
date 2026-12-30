// Genera la web en landing/dist a partir de src/. Sin dependencias:
//
//   node landing/build.mjs
//
// - src/pages/<página>.html  → dist/<página>.html
// - src/guias/<slug>.html    → dist/guias/<slug>.html (el catálogo está en guias.mjs)
// - src/en/{pages,guias}/…    → dist/en/… (los mismos nombres y las mismas anclas, en inglés)
//
// Cada fuente empieza con un comentario JSON con sus datos y sigue con el cuerpo.
// Marcas admitidas: {{root}} (ruta a la raíz de su idioma), {{cli}}, {{desktop}}, {{dot}} (versiones),
// {{fecha}} y {{resumen}} (última versión), {{guias}} y {{tareas}} (índice de guías).
// 404.html es imprescindible: sin ella, Pages responde a un fichero que falta con la
// portada y un 200, y el navegador la guarda como si fuera el script.
// Los textos en inglés de guias.mjs están en guias.en.mjs y los de js/proyecto.js, en
// js/proyecto-en.js. Una página en español lleva a su versión en inglés a quien no tiene
// el español como primer idioma del navegador, salvo que haya elegido idioma en la barra.
// Los estilos, scripts e imágenes salen con un hash de su contenido en el nombre
// (styles.1a2b3c4d5e.css): en src/ se escriben sin él. También genera sitemap.xml y robots.txt.
// El build falla si queda una marca sin resolver, un enlace interno roto o algo sin traducir.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GUIDES, TASKS } from "./guias.mjs";
import { GUIDES_EN, TASKS_EN } from "./guias.en.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = { es: "src", en: "src/en" };
const DIST = path.join(HERE, "dist");
const read = (...p) => fs.readFileSync(path.join(HERE, ...p), "utf8").replaceAll("\r\n", "\n");

// Lo único que hay que tocar aquí al publicar una versión.
const RELEASE = {
  cli: "0.22.0",
  desktop: "0.14.0",
  dot: "0.6.0",
  fecha: "27 de diciembre de 2026",
  resumen: "El chat abre más rápido.",
  en: { fecha: "27 December 2026", resumen: "Chat opens faster." }
};

const SITE = "https://taskplatform.pro";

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
const NAV_EN = { inicio: "home", guias: "guides", novedades: "news", proyecto: "project" };

const TEXT = {
  es: {
    skip: "Saltar al contenido", nav: "Navegación principal", theme: "Cambiar tema claro u oscuro", themeShort: "tema",
    made: "hecho con Stratum y mucho café", guides: "guías", news: "novedades", control: "evaluación y guardas",
    soon: "próxima versión", allGuides: "Todas las guías", more: "Más guías", prev: "anterior", next: "siguiente", here: "en esta guía"
  },
  en: {
    skip: "Skip to content", nav: "Main navigation", theme: "Switch between light and dark theme", themeShort: "theme",
    made: "made with Stratum and plenty of coffee", guides: "guides", news: "news", control: "evaluation and guards",
    soon: "next release", allGuides: "All guides", more: "More guides", prev: "previous", next: "next", here: "in this guide"
  }
};

// Catálogo de guías por idioma: el orden y los slugs son los de guias.mjs.
function translated(items, dict, what) {
  return items.map((it) => {
    if (!dict[it.slug]) throw new Error(`guias.en.mjs: falta ${what} «${it.slug}».`);
    return { slug: it.slug, soon: it.soon, ...dict[it.slug] };
  });
}
const CATALOG = {
  es: { guides: GUIDES, tasks: TASKS },
  en: {
    guides: GUIDES.map((g) => {
      if (!GUIDES_EN.groups[g.title]) throw new Error(`guias.en.mjs: falta el grupo «${g.title}».`);
      return { title: GUIDES_EN.groups[g.title], items: translated(g.items, GUIDES_EN.items, "la guía") };
    }),
    tasks: translated(TASKS, TASKS_EN, "la tarea")
  }
};

const ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%230a0a0b'/%3E%3Cpath d='M8 10l6 6-6 6' stroke='%23F59E0B' stroke-width='3' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3Cpath d='M16 22h8' stroke='%23F59E0B' stroke-width='3' stroke-linecap='round'/%3E%3C/svg%3E";

const attr = (s) => s.replace(/<[^>]+>/g, "").replaceAll("&", "&amp;").replaceAll('"', "&quot;");

function parse(file) {
  const m = read(file).match(/^<!--(\{[\s\S]*?\})-->\n([\s\S]*)$/);
  if (!m) throw new Error(`${file}: falta el comentario JSON inicial.`);
  return { ...JSON.parse(m[1]), body: m[2] };
}

// Va en línea y antes que nada, para no pintar una página que se va a abandonar.
// Los rastreadores se quedan: si no, solo indexarían la versión en inglés.
const pickLanguage = (href) => `
    <script>
      (function () {
        var KEY = "stratum-landing-lang", saved = null, asked = /[?&]lang=es\\b/.test(location.search);
        try { if (asked) localStorage.setItem(KEY, "es"); saved = localStorage.getItem(KEY); } catch (e) {}
        if (asked || saved === "es" || /bot|crawl|spider|slurp|preview/i.test(navigator.userAgent)) return;
        var first = (navigator.languages && navigator.languages[0]) || navigator.language || "es";
        if (saved !== "en" && /^(es|ca|gl|eu)\\b/i.test(first)) return;
        location.replace("${href}" + location.search + location.hash);
      })();
    </script>`;

// Dirección pública de una página: Pages las sirve sin .html.
const url = (lang, name) => `${SITE}/${lang === "en" ? "en/" : ""}${name.replace(/(^index)?\.html$/, "")}`;

// `root` es la raíz del idioma de la página; `base`, la de la web (estilos, scripts, imágenes).
function layout({ lang, name, page, root, base, title, description, scripts = [], body }) {
  const t = TEXT[lang];
  const nav = NAV.map(([id, href, label], i) =>
    `<li><a href="${root}${href}"${id === page ? ' class="active" aria-current="page"' : ""}>${i}:${(lang === "en" && NAV_EN[id]) || label}</a></li>`).join("\n        ");
  const js = ["js/base.js", ...scripts].map((s) => `<script src="${base}${s}" defer></script>`).join("\n    ");
  const lost = name === "404.html";
  const twin = `${base}${lang === "en" ? "" : "en/"}${lost ? "index.html" : name}`;
  const alternates = lost ? "" : `
    <link rel="canonical" href="${url(lang, name)}" />
    <link rel="alternate" hreflang="es" href="${url("es", name)}" />
    <link rel="alternate" hreflang="en" href="${url("en", name)}" />
    <link rel="alternate" hreflang="x-default" href="${url("es", name)}" />`;
  const other = lang === "en"
    ? `<a class="tbtn" id="lang-toggle" href="${twin}?lang=es" hreflang="es" lang="es" aria-label="Ver en español">es</a>`
    : `<a class="tbtn" id="lang-toggle" href="${twin}" hreflang="en" lang="en" aria-label="View in English">en</a>`;
  return `<!doctype html>
<html lang="${lang}" data-theme="dark">
  <head>
    <meta charset="UTF-8" />${lang === "es" && !lost ? pickLanguage(twin) : ""}
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <meta name="description" content="${attr(description)}" />
    <meta name="theme-color" content="#0a0a0b" />${alternates}
    <link rel="icon" href="${ICON}" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,400;0,500;0,700;0,800;1,400&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="${base}styles.css" />
  </head>
  <body data-page="${page}">
    <a class="skip" href="#main">${t.skip}</a>
    <div class="crt" aria-hidden="true"></div>
    <nav class="tmux" aria-label="${t.nav}">
      <a class="tmux-session" href="${root}index.html">[stratum]</a>
      <ul class="tmux-windows" role="list">
        ${nav}
      </ul>
      <div class="tmux-right">
        ${other}
        <button class="tbtn" id="theme-toggle" type="button" aria-label="${t.theme}">◐ ${t.themeShort}</button>
      </div>
    </nav>

${body}
    <footer class="footer">
      <div class="wrap">
        <div><span class="p">❯</span> exit <span class="dim">· Apache-2.0 · ${t.made}</span></div>
        <div class="footer-links">
          <a href="${root}guias.html">${t.guides}</a>
          <a href="${root}novedades.html">${t.news}</a>
          <a href="${root}control.html">${t.control}</a>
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

function guideIndex(lang) {
  const soon = `<span class="pre-tag">${TEXT[lang].soon}</span>`;
  return CATALOG[lang].guides.map((g) => `<section>
        <h2>${g.title}</h2>
        ${g.items.map((it) => {
          const heads = [...read(SRC[lang], "guias", `${it.slug}.html`).matchAll(/<h2[^>]*>(.*?)<\/h2>/g)].map((m) => m[1]).join(" ");
          const find = attr([it.title, it.text, it.find ?? "", g.title, heads].join(" "));
          return `<a href="./guias/${it.slug}.html" data-find="${find}"><b>${it.title}${it.soon ? ` ${soon}` : ""}</b><span>${it.text}</span></a>`;
        }).join("\n        ")}
      </section>`).join("\n      ");
}

const taskList = (lang) => CATALOG[lang].tasks.map((t) =>
  `<a class="row" href="./guias/${t.slug}.html"><b>${t.title}</b><span>${t.text}</span><i aria-hidden="true">→</i></a>`).join("\n        ");

function guideBody(lang, guide, group, prev, next, body) {
  const t = TEXT[lang];
  const side = CATALOG[lang].guides.map((g) => `<div class="toc-group"><span class="toc-h">${g.title.toLowerCase()}</span>${g.items.map((it) =>
    `<a href="./${it.slug}.html"${it === guide ? ' class="active" aria-current="page"' : ""}>${it.short}</a>`).join("")}</div>`).join("\n        ");
  const heads = [...body.matchAll(/<h2 id="([^"]+)"[^>]*>(.*?)<\/h2>/g)];
  const near = (it, label) => it ? `<a href="./${it.slug}.html"><small>${label}</small>${it.title}</a>` : "<span></span>";
  return `    <div class="guide">
      <nav class="toc toc-all" aria-label="${t.allGuides}">
        ${side}
      </nav>
      <main id="main" class="doc article">
        <p class="crumb"><a href="../guias.html">${t.guides}</a> / ${group.title.toLowerCase()}</p>
        <h1>${guide.title}</h1>
${body}
        <nav class="near" aria-label="${t.more}">${near(prev, `← ${t.prev}`)}${near(next, `${t.next} →`)}</nav>
      </main>
      <nav class="toc toc-page" aria-label="${t.here}">
        <div class="toc-group"><span class="toc-h">${t.here}</span>${heads.map((h) => `<a href="#${h[1]}">${h[2].replace(/<[^>]+>/g, "").replace(/^\d+\. /, "")}</a>`).join("")}</div>
      </nav>
    </div>
`;
}

function fill(html, root, lang) {
  const vars = { ...RELEASE, ...(lang === "en" ? RELEASE.en : {}), root };
  const out = html
    .replace("{{guias}}", () => guideIndex(lang))
    .replace("{{tareas}}", () => taskList(lang))
    .replace(/\{\{(\w+)\}\}/g, (all, k) => vars[k] ?? all);
  const left = out.match(/\{\{\w+\}\}/);
  if (left) throw new Error(`Marca sin resolver: ${left[0]}`);
  return out;
}

/* ─── Generar ──────────────────────────────────────────────────── */

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(path.join(DIST, "guias"), { recursive: true });
fs.mkdirSync(path.join(DIST, "en/guias"), { recursive: true });
for (const f of STATIC) fs.cpSync(path.join(HERE, f), path.join(DIST, f), { recursive: true });

const pages = new Map();
for (const lang of ["es", "en"]) {
  const dir = lang === "en" ? "en/" : "";
  const up = lang === "en" ? "../" : "";
  for (const f of fs.readdirSync(path.join(HERE, "src/pages"))) {
    const src = parse(`${SRC[lang]}/pages/${f}`);
    // La 404 se sirve desde cualquier ruta, así que sus enlaces son absolutos.
    const root = src.root ?? "./";
    const base = src.root ? "/" : `./${up}`;
    pages.set(dir + f, fill(layout({ ...src, lang, name: f, root, base }), root, lang));
  }
  const flat = CATALOG[lang].guides.flatMap((g) => g.items.map((it) => ({ it, g })));
  flat.forEach(({ it, g }, i) => {
    const src = parse(`${SRC[lang]}/guias/${it.slug}.html`);
    const body = guideBody(lang, it, g, flat[i - 1]?.it, flat[i + 1]?.it, code(src.body));
    const name = `guias/${it.slug}.html`;
    pages.set(dir + name, fill(layout({ lang, name, page: "guias", root: "../", base: `../${up}`, title: `${it.title} · Stratum`, description: src.description, body }), "../", lang));
  });
}

/* ─── Nombres con hash ─────────────────────────────────────────── */

// Cloudflare deja que el navegador guarde CSS, JS e imágenes varias horas. Con el hash en
// el nombre, una página nunca carga el fichero de otra versión: o es el suyo o no está
// (y un 404 no se guarda). Con `?v=`, mientras se propagaba una publicación, el fichero
// antiguo se guardaba con la dirección del nuevo.
const hashed = new Map();
for (const f of fs.readdirSync(DIST, { recursive: true })) {
  const file = f.replaceAll("\\", "/");
  if (!/\.(css|js|png|jpe?g|webp|gif|svg)$/.test(file)) continue;
  const sum = createHash("sha1").update(fs.readFileSync(path.join(DIST, file))).digest("hex").slice(0, 10);
  const name = file.replace(/(\.\w+)$/, `.${sum}$1`);
  fs.renameSync(path.join(DIST, file), path.join(DIST, name));
  hashed.set(file, name);
}
const resolve = (from, rel) => rel.startsWith("/") ? rel.slice(1) : path.posix.join(path.posix.dirname(from), rel);
for (const [name, html] of pages) {
  pages.set(name, html.replace(/((?:href|src)=")([^"#?:]+)"/g, (all, pre, rel) => {
    const to = hashed.get(resolve(name, rel));
    return to ? `${pre}${path.posix.join(path.posix.dirname(rel), path.posix.basename(to)).replace(/^(?![./])/, "./")}"` : all;
  }));
}
for (const [name, html] of pages) fs.writeFileSync(path.join(DIST, name), html);

/* ─── Mapa del sitio ───────────────────────────────────────────── */

const listed = [...pages.keys()].filter((n) => !n.startsWith("en/") && n !== "404.html");
const entry = (lang, name) => `  <url>
    <loc>${url(lang, name)}</loc>
    <xhtml:link rel="alternate" hreflang="es" href="${url("es", name)}"/>
    <xhtml:link rel="alternate" hreflang="en" href="${url("en", name)}"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="${url("es", name)}"/>
  </url>`;
fs.writeFileSync(path.join(DIST, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${["es", "en"].flatMap((lang) => listed.map((n) => entry(lang, n))).join("\n")}
</urlset>
`);
fs.writeFileSync(path.join(DIST, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);

/* ─── Comprobar enlaces internos y anclas ──────────────────────── */

const broken = [];
const ids = (html) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
function check(from, href) {
  const [file, anchor] = href.split("#");
  const rel = file.split("?")[0];
  const target = !rel ? from : resolve(from, rel);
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
for (const dir of ["", "en/"]) {
  for (const m of read("js/proyecto.js").matchAll(/href: "(\.\/[^"]+)"/g)) check(`${dir}novedades.html`, m[1]);
  for (const m of read("js/base.js").matchAll(/"((?:guias\/)?[\w-]+\.html(?:#[\w-]+)?)"/g)) check(`${dir}index.html`, m[1]);
}
// Las dos versiones tienen las mismas anclas: así un cambio en una no se olvida en la otra.
for (const [name, html] of pages) {
  if (name.startsWith("en/")) continue;
  const [es, en] = [ids(html), ids(pages.get(`en/${name}`))];
  const odd = [...es].find((id) => !en.has(id)) ?? [...en].find((id) => !es.has(id));
  if (odd) broken.push(`${name}: el ancla «${odd}» no está en los dos idiomas`);
}
const english = read("js/proyecto-en.js");
for (const m of read("js/proyecto.js").matchAll(/\btitle: ("(?:[^"\\]|\\.)*")/g))
  if (!english.includes(`${m[1]}: {`)) broken.push(`js/proyecto-en.js: falta ${m[1]}`);
if (broken.length) {
  console.error(`Enlaces rotos o textos sin traducir:\n  ${broken.join("\n  ")}`);
  process.exit(1);
}

console.log(`${pages.size} páginas en landing/dist, ${hashed.size} ficheros con hash y ${listed.length * 2} direcciones en el mapa.`);
