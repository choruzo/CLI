/* Stratum — común a todas las páginas: utilidades, tema, barra, copiar, lightbox,
   índice de cada guía, buscador de guías y descargas. Sin datos del repositorio. */

const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ═══ Utilidades ═══════════════════════════════════════════════════════════ */

// Las páginas en inglés cargan estos mismos scripts.
const EN = document.documentElement.lang === "en";
const T = (es, en) => (EN ? en : es);

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function storage(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* modo privado o almacenamiento bloqueado: solo se pierde la preferencia */ }
  return null;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 1800);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(T("✓ copiado al portapapeles", "✓ copied to clipboard"));
  } catch {
    toast(T("no se pudo copiar: selecciónalo a mano", "couldn't copy: select it by hand"));
  }
}

/* ═══ Enlaces antiguos ═════════════════════════════════════════════════════ */

// Antes todo vivía en index.html y guias.html: un enlace guardado con su ancla
// lleva ahora a la página que tiene ese contenido.
const MOVED = {
  inicio: {
    status: "proyecto.html", hitos: "proyecto.html#hitos", actividad: "proyecto.html#actividad", roadmap: "proyecto.html#roadmap",
    novedades: "novedades.html", desktop: "desktop.html", dot: "dot.html", trayectoria: "guias/traza.html", capturas: "cli.html#capturas"
  },
  guias: {
    cli: "cli.html", "cli-instalacion": "guias/instalar.html", instalador: "guias/instalar.html",
    "cli-configuracion": "guias/configuracion.html", "cli-uso": "guias/comandos.html",
    desktop: "guias/desktop.html", "desktop-instalacion": "guias/desktop.html#instalar",
    "desktop-configuracion": "guias/desktop.html#ajustes", "desktop-uso": "guias/desktop.html",
    problemas: "guias/problemas.html"
  }
};

function followMoved() {
  const target = MOVED[document.body.dataset.page]?.[location.hash.slice(1)];
  if (target) location.replace(target);
}

/* ═══ Tema y barra ═════════════════════════════════════════════════════════ */

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('meta[name="theme-color"]').setAttribute("content", theme === "light" ? "#f6f3ea" : "#0a0a0b");
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  setTheme(next);
  storage("stratum-landing-theme", next);
}

function initTheme() {
  const saved = storage("stratum-landing-theme");
  if (saved === "light" || saved === "dark") setTheme(saved);
  $("#theme-toggle").addEventListener("click", toggleTheme);
}

// El enlace al otro idioma conserva el ancla y recuerda la elección. La vuelta al
// español la apunta el script en línea de cada página (?lang=es), que llega antes.
function initLanguage() {
  if (/[?&]lang=es\b/.test(location.search)) history.replaceState(null, "", location.pathname + location.hash);
  const link = $("#lang-toggle");
  link.addEventListener("click", () => {
    if (!EN) storage("stratum-landing-lang", "en");
    link.hash = location.hash;
  });
}

// En móvil la barra se desplaza en horizontal: la ventana activa tiene que verse.
function initBar() {
  const list = $(".tmux-windows");
  const active = $(".active", list);
  if (active) list.scrollLeft = active.offsetLeft - list.offsetLeft - 16;
}

/* ═══ Cabeceras tecleadas y revelado ═══════════════════════════════════════ */

function initCommandHeaders() {
  if (REDUCED) return;
  const heads = $$(".cmd[data-cmd]");
  heads.forEach((h) => { h.setAttribute("aria-label", h.dataset.cmd); h.textContent = ""; });
  const io = new IntersectionObserver((entries) => {
    entries.forEach(async (en) => {
      if (!en.isIntersecting || en.target.dataset.done) return;
      en.target.dataset.done = "1";
      const text = en.target.dataset.cmd;
      for (let i = 1; i <= text.length; i++) {
        en.target.innerHTML = esc(text.slice(0, i)) + `<span class="caret"></span>`;
        await sleep(22);
      }
      setTimeout(() => en.target.querySelector(".caret")?.remove(), 1600);
    });
  }, { threshold: 0.6 });
  heads.forEach((h) => io.observe(h));
}

function initReveal() {
  if (REDUCED) return;
  const items = $$(".kpi, .panel, .news-card, .road, .pr");
  items.forEach((el) => el.classList.add("reveal"));
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); }
    });
  }, { threshold: 0.08 });
  items.forEach((el) => io.observe(el));
}

/* ═══ Copiar ═══════════════════════════════════════════════════════════════ */

/* El instalador que se ofrece es el del sistema de quien visita. */
function initInstall() {
  const cmd = $("#install-cmd");
  if (!cmd) return;
  const platform = navigator.userAgentData?.platform || navigator.platform || "";
  if (!/win/i.test(platform)) return;
  cmd.textContent = "irm https://taskplatform.pro/install.ps1 | iex";
  $("#install-copy").dataset.copy = cmd.textContent;
  $("#install-other").textContent = T("linux, macos y npm", "linux, macos and npm");
}

function initCopy() {
  $$(".copy").forEach((b) => b.addEventListener("click", () => copyText(b.dataset.copy)));
  $$(".code").forEach((block) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tbtn code-copy";
    btn.textContent = T("⧉ copiar", "⧉ copy");
    btn.setAttribute("aria-label", T("Copiar el bloque de código", "Copy the code block"));
    btn.addEventListener("click", () => copyText($("pre", block).textContent));
    block.prepend(btn);
  });
}

/* ═══ Capturas ampliadas ═══════════════════════════════════════════════════ */

function initLightbox() {
  const shots = $$(".shot");
  if (!shots.length) return;
  const lb = document.createElement("div");
  lb.className = "lightbox";
  lb.hidden = true;
  lb.setAttribute("role", "dialog");
  lb.setAttribute("aria-modal", "true");
  lb.setAttribute("aria-label", T("Vista ampliada", "Enlarged view"));
  lb.innerHTML = `<button class="tbtn lightbox-close" type="button">${T("[x] cerrar", "[x] close")}</button><img class="lightbox-img" alt="" />`;
  document.body.append(lb);
  const img = $("img", lb);
  let opener = null;
  const close = () => { lb.hidden = true; document.body.style.overflow = ""; opener?.focus(); };
  shots.forEach((b) => b.addEventListener("click", () => {
    opener = b;
    img.src = $("img", b).src;
    img.alt = $("img", b).alt;
    lb.hidden = false;
    document.body.style.overflow = "hidden";
    $(".lightbox-close", lb).focus();
  }));
  lb.addEventListener("click", close);
  // El botón de cerrar es lo único enfocable: el foco no sale del diálogo.
  lb.addEventListener("keydown", (e) => { if (e.key === "Tab") e.preventDefault(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !lb.hidden) close(); });
}

/* ═══ Índice de la página y buscador de guías ══════════════════════════════ */

function initToc() {
  const toc = $(".toc-page");
  if (!toc) return;
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      const link = en.isIntersecting && $(`a[href="#${en.target.id}"]`, toc);
      if (!link) return;
      $$(".active", toc).forEach((a) => a.classList.remove("active"));
      link.classList.add("active");
    });
  }, { rootMargin: "-10% 0px -75% 0px" });
  $$("a[href^='#']", toc).forEach((a) => {
    const target = document.getElementById(a.hash.slice(1));
    if (target) io.observe(target);
  });
}

function initGuideSearch() {
  const input = $("#guide-search");
  if (!input) return;
  const plain = (s) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  const guides = $$("[data-find]").map((el) => ({ el, text: plain(el.dataset.find) }));
  const filter = () => {
    const words = plain(input.value).split(/\s+/).filter(Boolean);
    guides.forEach((g) => { g.el.hidden = !words.every((w) => g.text.includes(w)); });
    $$(".hub section").forEach((s) => { s.hidden = !$("[data-find]:not([hidden])", s); });
    $("#tasks").hidden = words.length > 0;
    const n = guides.filter((g) => !g.el.hidden).length;
    $("#guide-count").textContent = !words.length ? "" : n ? `${n} ${n === 1 ? T("guía", "guide") : T("guías", "guides")}` : T("grep: sin coincidencias. Prueba con otra palabra.", "grep: no matches. Try another word.");
  };
  input.addEventListener("input", filter);
  filter();
}

/* ═══ Descargas: última release de Desktop o de Dot ════════════════════════ */

// Los enlaces del HTML apuntan a una versión concreta y funcionan sin red;
// si la API responde, se sustituyen por los de la release más reciente.
async function initDownloads() {
  const box = $("[data-release]");
  if (!box) return;
  const prefix = box.dataset.release;
  const res = await fetch("https://api.github.com/repos/choruzo/CLI/releases?per_page=30");
  if (!res.ok) return;
  const release = (await res.json()).find((r) => !r.draft && r.tag_name.startsWith(prefix) && /^\d/.test(r.tag_name.slice(prefix.length)));
  if (!release) return;
  $$("[data-asset]", box).forEach((a) => {
    const asset = release.assets.find((x) => x.name.endsWith(a.dataset.asset));
    if (asset) a.href = asset.browser_download_url;
  });
  $("[data-all]", box).href = release.html_url;
  const version = release.tag_name.slice(prefix.length);
  $$("[data-version]").forEach((el) => { el.textContent = version; });
}

followMoved();
initTheme();
initLanguage();
initBar();
initInstall();
initCopy();
initLightbox();
initCommandHeaders();
initToc();
initGuideSearch();
initDownloads().catch(() => { /* sin red o límite de la API: valen los enlaces fijos */ });
