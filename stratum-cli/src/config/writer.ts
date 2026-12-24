import { existsSync, writeFileSync, copyFileSync, mkdirSync, renameSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import {
  findConfigFile,
  GLOBAL_CONFIG_PATH,
  readConfigFile,
  validateConfigLayer,
} from './loader.js';
import { assignByDotPath, getByDotPath, setByDotPath, unsetByDotPath } from './dot-path.js';
import { CONFIG_SCHEMA_VERSION, checkSchemaVersion } from './schema-version.js';
import { DEFAULT_GUARD_ACTIONS } from '../tools/guards.js';
import type { ProviderConfigInput } from './schema.js';

/**
 * Escritura de `.stratumrc.json` para el wizard de providers (Hito 3.5).
 *
 * Importante: aquí se lee y escribe el JSON **crudo**, sin expansión de
 * variables de entorno — los placeholders `${VAR}` deben preservarse tal cual
 * en disco y los secretos expandidos nunca deben persistirse.
 */

/**
 * Resuelve dónde escribir la config: el `.stratumrc.json` de proyecto si existe
 * (búsqueda ascendente desde `cwd`), o el global `~/.stratum/.stratumrc.json`.
 */
export function resolveWritableConfigPath(startDir?: string): string {
  return findConfigFile(startDir ?? process.cwd()) ?? GLOBAL_CONFIG_PATH;
}

/**
 * Escritura atómica (temporal + rename en el mismo directorio). La config la
 * comparten la CLI y Stratum Desktop, que la vigila: sin esto, un lector podía
 * ver el fichero a medio escribir (15.7).
 */
export function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf-8');
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function readRaw(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  return readConfigFile(path);
}

/**
 * Escribe la config validándola primero (con env vars expandidas, como hace el
 * loader) y haciendo backup `.bak` del archivo previo si existía.
 *
 * @returns ruta del backup creado, o `null` si no había archivo previo.
 */
export function writeConfigWithBackup(
  path: string,
  raw: Record<string, unknown>,
  globalPath: string = GLOBAL_CONFIG_PATH,
): string | null {
  // Validar el resultado final antes de tocar el disco, como lo verá el
  // loader (una capa de proyecto, fusionada con la global).
  validateConfigLayer(path, raw, globalPath);

  let backupPath: string | null = null;
  if (existsSync(path)) {
    backupPath = `${path}.bak`;
    copyFileSync(path, backupPath);
  }

  writeFileAtomic(path, JSON.stringify(raw, null, 2) + '\n');
  return backupPath;
}

export interface UpsertProviderResult {
  configPath: string;
  backupPath: string | null;
  created: boolean; // true si el archivo no existía
}

/**
 * Añade o actualiza un provider en la config sin tocar los demás.
 * Si `makeDefault` es true, actualiza también `provider.default`.
 */
export function upsertProvider(
  name: string,
  providerCfg: ProviderConfigInput,
  makeDefault: boolean,
  configPath?: string,
): UpsertProviderResult {
  const path = configPath ?? resolveWritableConfigPath();
  const created = !existsSync(path);
  const raw = readRaw(path);

  const providerBlock = (raw['provider'] ?? {}) as Record<string, unknown>;
  const providers = (providerBlock['providers'] ?? {}) as Record<string, unknown>;

  providers[name] = providerCfg;
  providerBlock['providers'] = providers;
  if (makeDefault || !providerBlock['default']) {
    providerBlock['default'] = name;
  }
  raw['provider'] = providerBlock;

  const backupPath = writeConfigWithBackup(path, raw);
  return { configPath: path, backupPath, created };
}

export interface RemoveProviderResult {
  configPath: string;
  backupPath: string | null;
  /** Nuevo default si el eliminado era el default y quedaban otros. */
  newDefault: string | null;
}

/** Elimina un provider. Si era el default, promueve el primero restante. */
export function removeProvider(name: string, configPath?: string): RemoveProviderResult {
  const path = configPath ?? resolveWritableConfigPath();
  const raw = readRaw(path);

  const providerBlock = raw['provider'] as Record<string, unknown> | undefined;
  const providers = providerBlock?.['providers'] as Record<string, unknown> | undefined;
  if (!providerBlock || !providers || !(name in providers)) {
    throw new Error(`Provider "${name}" no existe en ${path}`);
  }

  delete providers[name];
  const remaining = Object.keys(providers);

  let newDefault: string | null = null;
  if (remaining.length === 0) {
    delete raw['provider'];
  } else if (providerBlock['default'] === name) {
    newDefault = remaining[0];
    providerBlock['default'] = newDefault;
  }

  const backupPath = writeConfigWithBackup(path, raw);
  return { configPath: path, backupPath, newDefault };
}

/**
 * Elimina un provider de todos los ficheros que lo definen (el de proyecto y
 * el global): quitarlo solo de una capa lo dejaría vivo por la otra. Con la
 * entrada se van su modelo por defecto y sus ajustes por modelo (`models`).
 * Primero la capa de proyecto, que se valida fusionada con la global.
 */
export function removeProviderEverywhere(name: string, startDir?: string): RemoveProviderResult[] {
  const projectPath = findConfigFile(startDir ?? process.cwd());
  const paths = [...new Set([projectPath, GLOBAL_CONFIG_PATH])].filter(
    (p): p is string => !!p && hasProvider(p, name),
  );
  if (paths.length === 0) {
    throw new Error(`Provider "${name}" no existe en ningún .stratumrc.json`);
  }
  return paths.map((path) => removeProvider(name, path));
}

/** Cambia el provider default (comando `stratum provider use`). */
export function setDefaultProvider(
  name: string,
  configPath?: string,
): { configPath: string; backupPath: string | null } {
  const path = configPath ?? resolveWritableConfigPath();
  const raw = readRaw(path);

  const providerBlock = raw['provider'] as Record<string, unknown> | undefined;
  const providers = providerBlock?.['providers'] as Record<string, unknown> | undefined;
  if (!providerBlock || !providers || !(name in providers)) {
    throw new Error(`Provider "${name}" no existe en ${path}`);
  }

  providerBlock['default'] = name;
  const backupPath = writeConfigWithBackup(path, raw);
  return { configPath: path, backupPath };
}

/** Lee el bloque crudo de un provider (con `${VAR}` sin expandir), si existe. */
export function readRawProvider(name: string, configPath?: string): Record<string, unknown> | null {
  const path = configPath ?? resolveWritableConfigPath();
  const raw = readRaw(path);
  const providers = (raw['provider'] as Record<string, unknown> | undefined)?.['providers'] as
    | Record<string, unknown>
    | undefined;
  const entry = providers?.[name];
  return entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
}

function hasProvider(path: string, name: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return readRawProvider(name, path) !== null;
  } catch {
    return false;
  }
}

/**
 * Fija el `model` de un provider ya configurado, en el fichero que lo define
 * (el de proyecto si lo declara, si no el global). Devuelve la ruta escrita, o
 * `null` si ningún fichero escribible declara ese provider.
 */
export function setProviderModel(name: string, model: string, startDir?: string): string | null {
  const projectPath = findConfigFile(startDir ?? process.cwd());
  const path = [projectPath, GLOBAL_CONFIG_PATH].find(
    (p): p is string => !!p && hasProvider(p, name),
  );
  if (!path) return null;

  const raw = readRaw(path);
  const providers = (raw['provider'] as Record<string, unknown>)['providers'] as Record<
    string,
    Record<string, unknown>
  >;
  providers[name]['model'] = model;
  writeConfigWithBackup(path, raw);
  return path;
}

/**
 * Preferencia del usuario que fija la propia TUI (`/verbosity`): va a la config
 * global, salvo que el `.stratumrc.json` de proyecto ya declare la clave — ahí
 * manda el de proyecto y escribir en el global no se notaría. Valida y escribe
 * de forma atómica como `setConfigValue`; devuelve la ruta escrita.
 */
export function setUserPreference(
  key: string,
  value: string,
  cwd: string = process.cwd(),
  globalPath: string = GLOBAL_CONFIG_PATH,
): string {
  const projectPath = findConfigFile(cwd);
  const path =
    projectPath && getByDotPath(readRaw(projectPath), key) !== undefined ? projectPath : globalPath;
  const raw = readRaw(path);
  setByDotPath(raw, key, value);
  validateConfigLayer(path, raw, globalPath);
  writeFileAtomic(path, JSON.stringify(raw, null, 2) + '\n');
  return path;
}

/**
 * `stratum config set` y `/config set`: fija una clave en el `.stratumrc.json`
 * de proyecto (el más cercano hacia arriba, o uno nuevo en `cwd`), validando
 * el resultado como lo verá el loader y escribiendo de forma atómica. Lanza
 * `ConfigError` (o `Error` si la clave no es válida) sin tocar el disco.
 */
export function setConfigValue(key: string, value: string, cwd: string = process.cwd()): string {
  const path = findConfigFile(cwd) ?? join(cwd, '.stratumrc.json');
  const raw = readRaw(path);
  setByDotPath(raw, key, value);
  validateConfigLayer(path, raw);
  writeFileAtomic(path, JSON.stringify(raw, null, 2) + '\n');
  return path;
}

/**
 * `stratum config set --global`: como `setConfigValue`, pero SIEMPRE sobre el
 * `.stratumrc.json` global, nunca sobre uno de proyecto que se encuentre
 * subiendo desde el `cwd` (Stratum Desktop lo llama desde un directorio que no
 * controla). Con `json`, `value` es JSON y se guarda tal cual, sin la coerción
 * de texto: así se fijan valores tipados, listas y objetos enteros (un provider
 * nuevo necesita `type` y `baseUrl` a la vez). Valida el resultado antes de
 * escribir; un fichero de un `schemaVersion` más nuevo lanza y no se toca.
 */
export function setGlobalConfigValue(
  key: string,
  value: string,
  options: { json?: boolean } = {},
  globalPath: string = GLOBAL_CONFIG_PATH,
): string {
  const raw = readRaw(globalPath);
  if (options.json) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error('El valor no es un JSON válido.');
    }
    assignByDotPath(raw, key, parsed);
  } else {
    setByDotPath(raw, key, value);
  }
  validateConfigLayer(globalPath, raw, globalPath);
  writeFileAtomic(globalPath, JSON.stringify(raw, null, 2) + '\n');
  return globalPath;
}

/**
 * `stratum config unset --global`: quita una clave del `.stratumrc.json` global
 * para que vuelva a valer el default (o un bloque entero, como un provider).
 * Valida lo que queda antes de escribir y deja backup, porque lo quitado puede
 * llevar una clave de API. Devuelve `false`, sin escribir, si no estaba.
 */
export function unsetGlobalConfigValue(
  key: string,
  globalPath: string = GLOBAL_CONFIG_PATH,
): boolean {
  const raw = readRaw(globalPath);
  if (!unsetByDotPath(raw, key)) return false;
  writeConfigWithBackup(globalPath, raw, globalPath);
  return true;
}

/** Lo que `stratum config list --global --json` imprime (formato 1). */
export interface GlobalConfigSnapshot {
  format: 1;
  path: string;
  exists: boolean;
  /** Versión del formato que entiende este Stratum. */
  supportedSchemaVersion: number;
  /** `false` si el fichero es de un Stratum más nuevo: no se escribe. */
  writable: boolean;
  /** El JSON del fichero tal cual, con `${VAR}` sin expandir. */
  raw: Record<string, unknown>;
  /** La config completa con los valores por defecto (sin leer el fichero). */
  defaults: Record<string, unknown>;
  /**
   * La acción de cada comando vigilado cuando `tools.guardedCommands` no la fija.
   * No sale en `defaults` porque el schema deja ese mapa vacío: el default lo pone
   * el runtime. Desktop lo necesita para dejar solo endurecerlas.
   */
  guards: Record<string, string>;
}

/**
 * La config global cruda más los valores por defecto del schema, para un
 * cliente que pinta un formulario y decide qué es herencia y qué está fijado.
 * No expande variables de entorno: un secreto `${VAR}` sale como se escribió.
 */
export function readGlobalConfigSnapshot(
  globalPath: string = GLOBAL_CONFIG_PATH,
): GlobalConfigSnapshot {
  const exists = existsSync(globalPath);
  const raw = exists ? readConfigFile(globalPath) : {};
  const check = checkSchemaVersion(raw['schemaVersion'], CONFIG_SCHEMA_VERSION);
  return {
    format: 1,
    path: globalPath,
    exists,
    supportedSchemaVersion: CONFIG_SCHEMA_VERSION,
    writable: check.ok,
    raw,
    defaults: validateConfigLayer(globalPath, {}, globalPath) as unknown as Record<string, unknown>,
    guards: { ...DEFAULT_GUARD_ACTIONS },
  };
}
