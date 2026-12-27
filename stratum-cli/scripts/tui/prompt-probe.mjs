// Solo en el proyecto temporal del benchmark. No escribir cabeceras ni credenciales.
import { writeFileSync } from 'node:fs';
const original = globalThis.fetch;
globalThis.fetch = (url, opts) => {
  if (String(url).endsWith('/chat/completions')) {
    writeFileSync('prompt-body.json', opts.body, { flag: 'wx', mode: 0o600 });
  }
  return original(url, opts);
};
