import { execa } from 'execa';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { loadPlugins } from './index.js';
import { installPlugin, packageSpec, listInstalled, removePlugin } from './packages.js';
import { StratumConfigSchema } from '../config/schema.js';
import { ProfileLoader } from '../agent/profiles.js';
import { SkillRegistry } from '../skills/registry.js';
import { inspectProject, TrustStore } from './trust.js';
import { MARKER_FILE } from '../runtime/managed-install.js';

let root: string, cwd: string, pluginsDir: string, globalConfigPath: string, trustFile: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stratum-pkg-'));
  cwd = join(root, 'repo');
  mkdirSync(cwd);
  pluginsDir = join(root, 'home', 'plugins');
  globalConfigPath = join(root, 'home', '.stratumrc.json');
  trustFile = join(root, 'home', 'trust.json');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function put(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}
function load(extra: Partial<Parameters<typeof loadPlugins>[0]> = {}) {
  return loadPlugins({
    cwd,
    pluginsDir,
    globalConfigPath,
    trustFile,
    config: StratumConfigSchema.parse({}),
    ...extra,
  });
}
const pkg = '@ejemplo/stratum-plugin-demo';
function npm(version: string, apiVersion = 1) {
  return vi.fn(async (_: string, path: string, args: string[]) => {
    expect(args).toContain('--ignore-scripts');
    const folder = join(path, 'node_modules', pkg);
    put(
      join(folder, 'package.json'),
      JSON.stringify({ name: pkg, version, stratum: { apiVersion } }),
    );
    put(
      join(folder, 'commands', 'hola.md'),
      '---\ndescription: Di hola\n---\nHola $ARGUMENTS · $ARGUMENTS',
    );
    put(join(folder, 'agents', 'revisor.md'), '---\ndescription: Revisor\n---\nLee con cuidado.');
    put(
      join(folder, 'skills', 'revisor', 'SKILL.md'),
      '---\nname: revisor\ndescription: Revisor\n---\nLee con cuidado.',
    );
    put(
      join(path, 'package-lock.json'),
      JSON.stringify({
        packages: { ['node_modules/' + pkg]: { version, integrity: 'sha512-YWJj' } },
      }),
    );
  });
}
it('instala recursos sin importar código, precedencia, actualiza y elimina solo una instalación gestionada', async () => {
  await installPlugin(pluginsDir, pkg, { runNpm: npm('1.0.0') });
  const host = await load();
  try {
    expect(host.report().loaded.map((p) => p.id)).toEqual(['demo']);
    expect(await host.runCommand('/hola', 'a$&')).toEqual({ prompt: 'Hola a$& · a$&' });
    const profile = () => new ProfileLoader(cwd, host.resourceRoots).resolve('revisor');
    const skill = () =>
      new SkillRegistry(cwd, {
        home: join(root, 'home'),
        packages: host.resourceRoots,
        builtin: false,
      }).resolve('revisor');
    expect(profile()?.source?.scope).toBe('plugin');
    expect(skill()?.scope).toBe('plugin');
    put(join(root, 'home', 'commands', 'hola.md'), 'Usuario');
    put(
      join(root, 'home', '.stratum', 'skills', 'revisor.md'),
      '---\nname: revisor\ndescription: Test\n---\nUsuario',
    );
    expect(skill()?.scope).toBe('user');
    put(
      join(cwd, '.stratum', 'skills', 'revisor.md'),
      '---\nname: revisor\ndescription: Test\n---\nProyecto',
    );
    put(join(cwd, '.stratum', 'agents', 'revisor.md'), '---\ndescription: Revisor\n---\nProyecto');
    expect(profile()?.source?.scope).toBe('project');
    expect(skill()?.scope).toBe('project');
    const user = await load();
    expect(await user.runCommand('/hola', '')).toEqual({ prompt: 'Usuario' });
    await user.dispose();
  } finally {
    await host.dispose();
  }
  await expect(
    installPlugin(pluginsDir, pkg, { update: true, runNpm: npm('2.0.0', 20) }),
  ).rejects.toThrow(/incompatible/);
  expect(listInstalled(pluginsDir)[0]?.version).toBe('1.0.0');
  await installPlugin(pluginsDir, pkg, { update: true, runNpm: npm('2.0.0') });
  expect(listInstalled(pluginsDir)[0]?.version).toBe('2.0.0');
  removePlugin(pluginsDir, 'demo');
  expect(listInstalled(pluginsDir)).toEqual([]);
});
it('un fallo de npm, rutas locales y marcadores rotos no sustituyen carpetas', async () => {
  for (const bad of ['--prefix', '../pkg', 'a@file:foo', 'https://pkg', 'git:user/pkg', 'a@npm:b'])
    expect(() => packageSpec(bad)).toThrow();
  await expect(
    installPlugin(pluginsDir, pkg, {
      runNpm: async () => {
        throw new Error('interrumpido');
      },
    }),
  ).rejects.toThrow(/interrumpido/);
  expect(listInstalled(pluginsDir)).toEqual([]);
  const marker = join(pluginsDir, 'demo', MARKER_FILE);
  put(marker, '{');
  expect(() => removePlugin(pluginsDir, 'demo')).toThrow();
  expect(existsSync(marker)).toBe(true);
  await expect(installPlugin(pluginsDir, pkg, { runNpm: npm('1.0.0') })).rejects.toThrow(
    /pertenece/,
  );
});
const plugin = (body = '') => "export default {id:'demo',apiVersion:1,setup(api){" + body + '}}';
it('sin decisión no ejecuta nada. La denegación persiste, también sin TTY. Un solo byte invalida la confianza', async () => {
  const entry = join(cwd, '.stratum', 'plugins', 'demo', 'index.mjs');
  const dep = join(dirname(entry), 'node_modules', 'local', 'index.mjs');
  put(
    entry,
    "import './node_modules/local/index.mjs';" +
      plugin("api.addPromptBlock({title:'OK',body:'prueba'});"),
  );
  put(dep, 'export default 1;');
  put(join(cwd, '.stratum', 'commands', 'hola.md'), 'Proyecto $ARGUMENTS');
  const check = async (expected: number, opts: Parameters<typeof load>[0] = {}) => {
    const h = await load(opts);
    try {
      expect(h.size, JSON.stringify(h.report().skipped)).toBe(expected);
      expect(await h.runCommand('/hola', 'A')).toEqual(
        expected ? { prompt: 'Proyecto A' } : undefined,
      );
    } finally {
      await h.dispose();
    }
  };
  await check(0);
  const askTrust = vi.fn(async () => 'denied' as const);
  await check(0, { askTrust });
  await check(0, { askTrust });
  expect(askTrust).toHaveBeenCalledTimes(1);
  await check(1, { trustProject: true });
  await check(0);
  const store = new TrustStore(trustFile);
  store.save(inspectProject(cwd)!, 'trusted');
  await check(1);
  put(dep, 'export default 2;');
  await check(0);
  await check(1, { askTrust: async () => 'trusted' });
  await check(1);
  put(
    join(cwd, '.stratumrc.json'),
    JSON.stringify({ plugins: { entries: { demo: { path: '.stratum/plugins/demo' } } } }),
  );
  await check(0);
  await check(1, { trustProject: true });
  put(trustFile, '{');
  await check(0);
  expect(readFileSync(trustFile, 'utf8')).toBe('{');
  await check(0, { disabled: true, trustProject: true });
});
it('no autoriza enlaces, imports externos, rutas externas ni cambios tras el consentimiento', async () => {
  const dir = join(cwd, '.stratum', 'plugins', 'demo');
  const outside = join(root, 'ext');
  put(join(outside, 'index.mjs'), plugin());
  mkdirSync(dir, { recursive: true });
  symlinkSync(outside, join(dir, 'link'), 'junction');
  expect(() => inspectProject(cwd)).toThrow(/Enlace/);
  rmSync(join(dir, 'link'), { recursive: true, force: true });
  const entry = join(dir, 'index.mjs');
  put(entry, plugin());
  const h = await load({
    askTrust: async () => {
      put(entry, plugin() + '\n');
      return 'trusted';
    },
  });
  expect(h.size).toBe(0);
  expect(h.report().skipped[0]?.reason).toMatch(/cambiado/);
  await h.dispose();
  put(
    join(cwd, '.stratumrc.json'),
    JSON.stringify({ plugins: { entries: { demo: { path: outside } } } }),
  );
  const rejected = await load({ trustProject: true });
  expect(rejected.size).toBe(0);
  await rejected.dispose();
  put(join(cwd, '.stratumrc.json'), '{}');
  put(entry, "import '../otro/helper.mjs';" + plugin());
  put(join(dirname(dir), 'otro', 'helper.mjs'), 'export default 9;');
  // Vitest sustituye import() por su resolvedor. Comprobamos la barrera de
  // Node también dentro de un proceso con el cargador real.
  const { stdout } = await execa(process.execPath, [
    '--import',
    'tsx',
    '--input-type=module',
    '-e',
    `
 import {loadPlugins} from './src/plugins/index.ts';
 import {StratumConfigSchema} from './src/config/schema.ts';
 const host=await loadPlugins({...JSON.parse(process.argv[1]),config:StratumConfigSchema.parse({}),trustProject:true});
 try{console.log(JSON.stringify(host.report()))}finally{await host.dispose()}
 `,
    JSON.stringify({ cwd, globalConfigPath, pluginsDir, trustFile }),
  ]);
  expect(JSON.parse(stdout).loaded).toHaveLength(0);
  expect(stdout).toMatch(/sale del plugin/);
});
