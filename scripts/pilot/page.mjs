/**
 * Lo que `pilot` ejecuta dentro de una ventana (Desktop o Dot) para verla como
 * texto y encontrar elementos. Se envía como código por WebDriver: aquí no hay
 * imports ni nada de Node dentro de `install`.
 *
 * Cada elemento manejable recibe una referencia (`e12`) que dura mientras el
 * elemento siga en el documento; no se toca el DOM de la app.
 */

/* eslint-disable no-undef */
function install() {
  if (window.__pilot) return;
  const ACTIVE =
    'button, a[href], input:not([type="hidden"]), textarea, select, summary, [contenteditable="true"], ' +
    '[role="button"], [role="tab"], [role="option"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="radio"], [role="link"]';
  const LANDMARK = 'nav, main, aside, dialog, [role="dialog"], [role="alertdialog"], [role="alert"], [role="status"], section[aria-label], [role="group"][aria-label], [role="region"]';
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD']);
  const ids = new WeakMap();
  const elements = new Map();
  let next = 1;

  const squash = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  const refOf = (el) => {
    if (!ids.has(el)) {
      ids.set(el, `e${next}`);
      elements.set(`e${next++}`, new WeakRef(el));
    }
    return ids.get(el);
  };
  const visible = (el) => {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.display === 'contents') return true;
    // Un contenedor de tamaño cero puede tener hijos visibles (posicionados).
    const box = el.getBoundingClientRect();
    return (box.width > 0 && box.height > 0) || el.childElementCount > 0;
  };
  const shown = (el) => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 0;

  const nameOf = (el) => {
    const label = squash(el.getAttribute('aria-label'));
    if (label) return label;
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const text = squash(by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' '));
      if (text) return text;
    }
    if (el.matches('input, textarea, select')) {
      return squash(el.labels?.[0]?.textContent) || squash(el.placeholder) || squash(el.title) || squash(el.name);
    }
    return squash(el.innerText) || squash(el.title) || squash(el.querySelector('img[alt]')?.alt);
  };
  const roleOf = (el) => {
    const role = el.getAttribute('role');
    if (role) return role;
    if (el.matches('a')) return 'link';
    if (el.matches('select')) return 'select';
    if (el.matches('input[type="checkbox"], input[type="radio"], input[type="range"], input[type="file"]')) return el.type;
    if (el.matches('input, textarea, [contenteditable]')) return 'textbox';
    return 'button';
  };
  const disabled = (el) => el.disabled === true || el.getAttribute('aria-disabled') === 'true' || !!el.closest('[inert]');
  const describe = (el) => {
    const state = [];
    if (disabled(el)) state.push('disabled');
    if (el === document.activeElement) state.push('focus');
    if (el.checked) state.push('checked');
    for (const a of ['checked', 'pressed', 'selected', 'expanded', 'current']) {
      const v = el.getAttribute(`aria-${a}`);
      if (v && (v !== 'false' || a === 'expanded')) state.push(v === 'true' ? a : `${a}=${v}`);
    }
    let value = '';
    if (el.matches('input:not([type="checkbox"]):not([type="radio"]), textarea, select')) {
      const raw = el.matches('select') ? squash(el.selectedOptions[0]?.textContent) : el.value;
      value = el.type === 'password' ? ` = (${raw.length} caracteres)` : ` = ${JSON.stringify(raw)}`;
    }
    return `[${refOf(el)}] ${roleOf(el)} ${JSON.stringify(nameOf(el).slice(0, 160))}${value}${state.length ? ` (${state.join(', ')})` : ''}`;
  };

  function outline() {
    const lines = [];
    const put = (depth, text) => lines.push('  '.repeat(depth) + text);
    const inlineOnly = (el) =>
      !el.querySelector(ACTIVE) &&
      !el.querySelector('iframe') &&
      ![...el.querySelectorAll('*')].some((d) => !/^(inline|contents|none)/.test(getComputedStyle(d).display));
    const walk = (el, depth) => {
      if (SKIP.has(el.tagName.toUpperCase()) || !visible(el)) return;
      if (el.matches(ACTIVE)) {
        if (shown(el)) put(depth, describe(el));
        return;
      }
      if (el.tagName === 'IFRAME') return put(depth, `iframe ${JSON.stringify(el.title || el.src.slice(0, 80))}`);
      if (el.tagName === 'IMG') return put(depth, `imagen ${JSON.stringify(el.alt)}`);
      if (el.tagName === 'PRE') return put(depth, el.innerText.trimEnd().split('\n').join(`\n${'  '.repeat(depth)}`));
      let inner = depth;
      if (el.matches(LANDMARK)) {
        const label = squash(el.getAttribute('aria-label'));
        put(depth, `<${el.getAttribute('role') ?? el.tagName.toLowerCase()}${label ? ` ${JSON.stringify(label)}` : ''}>`);
        inner++;
      }
      if (inlineOnly(el)) {
        const text = squash(el.innerText);
        const mark = /^H[1-6]$/.test(el.tagName) ? '# ' : el.tagName === 'LI' ? '- ' : '';
        if (text) put(inner, mark + text);
        return;
      }
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = squash(node.textContent);
          if (text) put(inner, text);
        } else if (node.nodeType === Node.ELEMENT_NODE) walk(node, inner);
      }
    };
    walk(document.body, 0);
    return lines.join('\n');
  }

  /**
   * `e12` (de un `look`), `css=…` o el nombre de un elemento. Por nombre manda el
   * exacto sobre el que solo lo contiene, y si hay varios no se elige: se listan.
   */
  function resolve(target, { editable = false } = {}) {
    // `problem` y no `error`: un valor con `error` es, para WebDriver, un fallo suyo.
    const fail = (problem) => ({ problem });
    const alive = (el) => (disabled(el) ? fail(`está deshabilitado: ${describe(el)}`) : { el });
    if (/^e\d+$/.test(target)) {
      const el = elements.get(target)?.deref();
      return el?.isConnected ? alive(el) : fail(`${target} ya no está en la ventana: vuelve a mirar`);
    }
    if (target.startsWith('css=')) {
      const found = [...document.querySelectorAll(target.slice(4))].filter(shown);
      if (found.length === 0) return fail(`nada visible casa con ${target}`);
      return found.length === 1 ? { el: found[0] } : fail(`${found.length} elementos casan con ${target}`);
    }
    const wanted = squash(target).toLowerCase();
    const all = [...document.querySelectorAll(editable ? 'input, textarea, [contenteditable="true"]' : ACTIVE)].filter(shown);
    const named = all.map((el) => [el, nameOf(el).toLowerCase()]);
    const exact = named.filter(([, n]) => n === wanted);
    const hits = (exact.length ? exact : named.filter(([, n]) => n.includes(wanted))).map(([el]) => el);
    if (hits.length === 0) return fail(`no hay ningún elemento «${target}»`);
    if (hits.length > 1) return fail(`hay ${hits.length} elementos «${target}», elige por referencia:\n${hits.map(describe).join('\n')}`);
    return alive(hits[0]);
  }

  /** Dónde escribir si no se dice: lo que tiene el foco, o el único campo visible. */
  function field() {
    const editable = 'input:not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]';
    if (document.activeElement?.matches(editable)) return { el: document.activeElement };
    const all = [...document.querySelectorAll(editable)].filter((el) => shown(el) && !disabled(el));
    if (all.length === 1) return { el: all[0] };
    return { problem: `di dónde escribir (--into): hay ${all.length} campos\n${all.map(describe).join('\n')}` };
  }

  window.__pilot = { outline, resolve, field, describe };
}

const INSTALL = `(${install.toString()})();`;
export const OUTLINE = `${INSTALL} return window.__pilot.outline();`;
export const RESOLVE = `${INSTALL} return window.__pilot.resolve(arguments[0], arguments[1]);`;
export const FIELD = `${INSTALL} return window.__pilot.field();`;
