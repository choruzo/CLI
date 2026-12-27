import { join } from 'node:path';
import { connectorsFile, enabledConnectorIds } from './store.js';

export type DesktopMode = 'chat' | 'code';

// Concesiones locales del usuario, fuera del repositorio y de la memoria de Dot.
export function desktopConnectorDir(dir: string, mode: DesktopMode): string {
  return join(dir, 'desktop', mode);
}

export function desktopConnectorsWanted(dir: string): boolean {
  return (['chat', 'code'] as const).some(
    (mode) => enabledConnectorIds(connectorsFile(desktopConnectorDir(dir, mode))).length > 0,
  );
}
