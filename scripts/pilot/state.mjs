/** Dónde se encuentra un laboratorio: un fichero por nombre en el directorio temporal. */
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const LAB_PREFIX = 'stratum-pilot-lab-';

export function stateFile(lab) {
  if (!/^[a-z0-9-]{1,40}$/i.test(lab)) throw new Error(`nombre de laboratorio no válido: ${lab}`);
  return join(tmpdir(), `stratum-pilot.${lab}.json`);
}
export const logFile = (lab) => stateFile(lab).replace(/\.json$/, '.log');

export function readState(lab) {
  try {
    return JSON.parse(readFileSync(stateFile(lab), 'utf8'));
  } catch {
    return null;
  }
}
