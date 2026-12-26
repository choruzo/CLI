import { createInterface } from 'node:readline';
import { askLine } from './readline-prompt.js';
import type { ProjectPlugins } from '../plugins/trust.js';

export function describeProject(project: ProjectPlugins) {
  const paths = [...project.files.keys()];
  const show = paths.filter((path) => !path.includes('/node_modules/'));
  const deps = paths.length - show.length;
  return [
    'Plugins del proyecto ' + JSON.stringify(project.root),
    ...show.map((path) => '  .stratum/' + JSON.stringify(path)),
    ...Object.keys(project.entries).map((name) => '  config · ' + name),
    ...(deps ? ['  + ' + deps + ' archivos de dependencias'] : []),
    'Huella ' + project.fingerprint,
  ].join('\n');
}

// Antes de montar Ink. En run se reserva stdout para la salida del agente.
export async function askPluginTrust(project: ProjectPlugins) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return 'skip' as const;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write(
      '\n' +
        describeProject(project) +
        '\nEl código se ejecutará con tus permisos. Los comandos pueden dar instrucciones al modelo.\n',
    );
    const answer = await askLine(
      rl,
      '¿Confiar en esta versión? [s] confiar · [n] omitir ahora · [d] denegar y recordar (n) ',
    );
    switch (answer?.trim().toLowerCase()) {
      case 's':
        return 'trusted' as const;
      case 'd':
        return 'denied' as const;
      default:
        return 'skip' as const;
    }
  } finally {
    rl.close();
  }
}
