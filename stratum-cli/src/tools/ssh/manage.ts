import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { GLOBAL_CONFIG_PATH, readConfigFile } from '../../config/loader.js';
import { writeConfigWithBackup } from '../../config/writer.js';

const aliasSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
  .refine((value) => !(value in Object.prototype), 'Reserved host alias');
const optionsSchema = z
  .object({
    host: z
      .string()
      .min(1)
      .max(253)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$|^::[a-fA-F0-9:]+$/),
    user: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[\w.\\@-]+$/),
    port: z.coerce.number().int().min(1).max(65535).default(22),
    key: z
      .string()
      .refine(
        (s) => (isAbsolute(s) || s.startsWith('~/')) && !/[\r\n\0$]/.test(s),
        'Use an absolute key path or ~/',
      )
      .optional(),
    passwordEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .optional(),
    agent: z.boolean().optional(),
    jumpHost: aliasSchema.optional(),
    fingerprint: z
      .string()
      .regex(/^SHA256:[A-Za-z0-9+/]{43}$/)
      .optional(),
    confirmAll: z.boolean().optional(),
  })
  .strict()
  .refine(
    (o) => [o.agent, o.passwordEnv, o.key].filter(Boolean).length === 1,
    'Choose exactly one of --agent, --key or --password-env',
  );

function inventory(path: string) {
  const raw = existsSync(path) ? readConfigFile(path) : {};
  const ssh = z
    .object({ hosts: z.record(z.unknown()).default({}) })
    .passthrough()
    .parse(raw.ssh ?? {});
  return { raw, ssh };
}

/** API de configuración local para la persona que administra el inventario.
 * Nunca recibe una contraseña ni expone esta operación al modelo. */
export function addHost(name: string, input: unknown, path = GLOBAL_CONFIG_PATH): void {
  const alias = aliasSchema.parse(name);
  const { key, passwordEnv, agent, fingerprint, ...base } = optionsSchema.parse(input);
  const { raw, ssh } = inventory(path);
  if (Object.hasOwn(ssh.hosts, alias)) throw new Error('El alias ya existe. No se ha modificado.');
  ssh.hosts[alias] = {
    ...base,
    ...(key
      ? { privateKey: key }
      : agent
        ? { useAgent: true }
        : { password: 'env:' + passwordEnv }),
    ...(fingerprint
      ? { hostKeyPolicy: 'strict', hostKeyHash: fingerprint }
      : { hostKeyPolicy: 'tofu' }),
  };
  writeConfigWithBackup(path, { ...raw, ssh }, path);
}

export function removeHost(name: string, path = GLOBAL_CONFIG_PATH): void {
  const alias = aliasSchema.parse(name);
  const { raw, ssh } = inventory(path);
  if (!Object.hasOwn(ssh.hosts, alias)) throw new Error('Alias ausente del inventario global.');
  delete ssh.hosts[alias];
  // El writer valida también los saltos que quedarían huérfanos antes de escribir.
  writeConfigWithBackup(path, { ...raw, ssh }, path);
}
