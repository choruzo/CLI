/** La pantalla de un terminal (celdas con color) como PNG, con un Edge/Chrome sin ventana. */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE16 = [
  '#0c0c0c', '#c50f1f', '#13a10e', '#c19c00', '#0037da', '#881798', '#3a96dd', '#cccccc',
  '#767676', '#e74856', '#16c60c', '#f9f1a5', '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2',
];
const FG = '#cccccc';
const BG = '#0c0c0c';

/** Color de una celda (`'default'`, índice de paleta o `#rrggbb`) en CSS. */
export function cssColor(value, fallback) {
  if (value === 'default') return fallback;
  if (typeof value === 'string') return value;
  if (value < 16) return BASE16[value];
  if (value >= 232) return `rgb(${Array(3).fill(8 + (value - 232) * 10).join(',')})`;
  const level = (n) => (n === 0 ? 0 : 55 + n * 40);
  const n = value - 16;
  return `rgb(${level(Math.floor(n / 36))},${level(Math.floor(n / 6) % 6)},${level(n % 6)})`;
}

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function cellsToHtml(rows) {
  const body = rows
    .map((row) => {
      const spans = row.map((c) => {
        let fg = cssColor(c.fg, FG);
        let bg = cssColor(c.bg, BG);
        if (c.inverse) [fg, bg] = [bg, fg];
        const style = `color:${fg};background:${bg};width:${c.width}ch${c.bold ? ';font-weight:bold' : ''}${c.dim ? ';opacity:.6' : ''}`;
        return `<i style="${style}">${escape(c.char || ' ')}</i>`;
      });
      return `<div>${spans.join('')}</div>`;
    })
    .join('');
  return `<!doctype html><meta charset="utf-8"><style>
body{margin:8px;background:${BG};font:14px/18px "Cascadia Mono",Consolas,"DejaVu Sans Mono",monospace}
div{white-space:pre;height:18px}i{display:inline-block;height:18px;font-style:normal;overflow:hidden;vertical-align:top}
</style>${body}`;
}

function browser() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA];
  const windows = roots
    .filter(Boolean)
    .flatMap((r) => [
      join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
  const others = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge'];
  const found = [...windows, ...others].find((p) => existsSync(p));
  if (!found) throw new Error('hace falta Edge o Chrome para capturar un terminal (usa `look`)');
  return found;
}

export async function termToPng(rows, file, tmp) {
  const dir = mkdtempSync(join(tmp, 'shot-'));
  try {
    const page = join(dir, 'screen.html');
    writeFileSync(page, cellsToHtml(rows));
    const width = Math.ceil((rows[0]?.length ?? 80) * 8.3) + 24;
    const height = rows.length * 18 + 16;
    await new Promise((done, fail) =>
      execFile(
        browser(),
        [
          '--headless',
          '--disable-gpu',
          '--no-first-run',
          `--user-data-dir=${join(dir, 'profile')}`,
          `--window-size=${width},${height}`,
          `--screenshot=${file}`,
          pathToFileURL(page).href,
        ],
        { timeout: 30_000, windowsHide: true },
        (err) => (err ? fail(err) : done()),
      ),
    );
    if (!existsSync(file)) throw new Error('el navegador no escribió la captura');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
