import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { z } from 'zod';
import { defaultEndpointDir } from '../../client/discovery.js';
import { bundledCatalog } from '../../connectors/active.js';
import { desktopConnectorDir } from '../../connectors/desktop.js';
import {
  connectorsFile,
  disableConnector,
  enableConnector,
  readConnectorsFile,
} from '../../connectors/store.js';
import {
  readConnectorSecrets,
  setConnectorSecrets,
  secretValueProblem,
} from '../../connectors/secrets.js';
import { authorizeGoogle, parseGoogleClientJson } from '../../connectors/oauth-google.js';
import { driveSources } from '../../connector-servers/drive/sources.js';
import { accessCheckOf } from '../../connectors/manifest.js';
import { toProtocolConnector } from '../../daemon/connectors-dto.js';
import { openInBrowser } from '../../trace/open-browser.js';
import { accessStatusOf } from '../../health/engine.js';
import { connectorProbe } from '../../watches/probe.js';
import { globalBoxConfig, manager } from './box.js';

const request = z
  .object({
    action: z.enum(['list', 'enable', 'disable', 'setup', 'check', 'start']),
    id: z.string().default(''),
    mode: z.enum(['chat', 'code']).default('chat'),
    values: z.record(z.string()).default({}),
  })
  .strict();

export async function desktopConnectors(
  input: unknown,
  dir = defaultEndpointDir(),
  box: Pick<
    ReturnType<typeof manager>,
    'start' | 'ensureConnectors' | 'connectorsStatus'
  > = manager(),
) {
  const { action, id, mode, values } = request.parse(input);
  const catalog = bundledCatalog();
  const dataDir = desktopConnectorDir(dir, mode);
  const file = connectorsFile(dataDir);
  let check: string | null = null;
  if (action === 'start') await box.start();
  else if (action !== 'list') {
    const m = catalog.get(id)?.manifest;
    if (!m || !m.agents.includes(mode === 'chat' ? 'assistant' : 'coding'))
      throw Error('Unknown connector');
    if (action === 'enable') {
      enableConnector(file, id);
      await box.ensureConnectors().catch(() => undefined);
    } else if (action === 'disable') disableConnector(file, id);
    else if (action === 'setup') {
      if (!m.secrets.length) throw Error('No setup');
      if (m.oauth) {
        const { clientId, clientSecret } = parseGoogleClientJson(values.client ?? '');
        const sources = values.DRIVE_SOURCES ?? '';
        if (id === 'drive' && (!driveSources(sources) || secretValueProblem(sources)))
          throw Error('Invalid sources');
        const result = await authorizeGoogle({
          clientId,
          clientSecret,
          scopes: m.oauth.scopes,
          openBrowser: openInBrowser,
          out: () => {},
        });
        setConnectorSecrets(dir, m, {
          [m.oauth.clientId]: clientId,
          [m.oauth.clientSecret]: clientSecret,
          [m.oauth.refreshToken]: result.refreshToken,
          ...(id === 'drive' ? { DRIVE_SOURCES: sources } : {}),
        });
      } else {
        if (!Object.keys(values).length) throw Error('Missing values');
        setConnectorSecrets(dir, m, values);
      }
    } else {
      const tool = accessCheckOf(m);
      if (!tool) throw Error('No access check');
      const result = await connectorProbe({ dataDir, secretsDir: dir, box: globalBoxConfig() }).run(
        id,
        [{ tool, args: {} }],
      );
      const first = result.kind === 'ran' && result.outcomes[0];
      check = first && first.ok ? accessStatusOf(first.result.estado) : 'error';
    }
  }
  const secrets = readConnectorSecrets(dir);
  const selections = (target: 'chat' | 'code') => {
    const state = readConnectorsFile(connectorsFile(desktopConnectorDir(dir, target)));
    if (state.state === 'absent') return [];
    if (state.state !== 'ok') throw Error('Invalid selection');
    return state.enabled;
  };
  const chat = selections('chat'),
    code = selections('code');
  return {
    box: (await box.connectorsStatus()).state,
    check,
    connectors: catalog.entries.map(({ manifest: m }) => ({
      ...toProtocolConnector(
        m,
        chat.find((e) => e.id === m.id),
        secrets,
      ),
      tools: m.tools.map(({ name, summary, readOnly }) => ({
        name,
        summary,
        readOnly: readOnly && !(m.id === 'drive' && name === 'drive_importar'),
      })),
      code: code.some((e) => e.id === m.id),
      oauth: !!m.oauth,
      canCheck: !!accessCheckOf(m),
    })),
  };
}

// IPC local. La entrada puede contener secretos. Nunca se reenvían errores crudos.
export const desktopCommand = new Command('desktop')
  .description('Desktop connector settings (JSON over stdin)')
  .action(async () => {
    try {
      const data = await desktopConnectors(JSON.parse(readFileSync(0, 'utf8')));
      process.stdout.write(JSON.stringify(data));
    } catch {
      process.stderr.write('Desktop connector request failed.\n');
      process.exitCode = 1;
    }
  });
