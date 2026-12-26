import { z } from 'zod';
import { REASONING_EFFORTS } from '../providers/reasoning.js';
import { unsafeReasonProblem } from '../security/secrets.js';
import { LSP_PRESETS } from '../lsp/presets.js';
import { CANARY_LANGUAGES } from '../voice/manifest.js';
import { DEFAULT_GLOBAL_HOTKEY, parseAccelerator } from './accelerator.js';

/** Ventana de contexto cuando ni la config ni `/models` dicen otra. */
export const DEFAULT_CONTEXT_WINDOW = 32768;

/**
 * Precio del backend en **USD por millón de tokens** (UX-3). Opcional: sin
 * esta sección el coste de cada turno queda sin definir — Stratum no estima
 * tarifas. `cachedInput`/`cacheWrite` solo hacen falta si el backend cobra la
 * caché a un precio distinto del de entrada.
 */
const PricingSchema = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cachedInput: z.number().nonnegative().optional(),
    cacheWrite: z.number().nonnegative().optional(),
  })
  .strict();

/**
 * M15 — visión declarada de un modelo (PRD de Stratum Dot §23.13 A7).
 * `coordinates`: cómo da el modelo un punto de la pantalla. `pixels`, en
 * píxeles de la captura; `norm1000`, normalizado a 0–1000 en cada eje (lo que
 * devuelven `gemma4` o `qwen3.6`: sin reescalar, parecen ciegos).
 */
export const ModelVisionSchema = z
  .object({
    coordinates: z.enum(['pixels', 'norm1000']).default('pixels'),
  })
  .strict();

export type ModelVision = z.infer<typeof ModelVisionSchema>;

/** Tamaño de imagen `ANCHOxALTO` en píxeles (`1024x1024`). */
export const IMAGE_SIZE_PATTERN = /^\d{2,4}x\d{2,4}$/;

/**
 * Generación de imágenes (`POST <baseUrl>/images/generations`, el endpoint
 * OpenAI-compatible). `provider`: uno de `provider.providers` (su `baseUrl` y
 * su `apiKey`); ausente, el `default`. `model`: el id del modelo de imágenes.
 */
export const ImageGenerationSchema = z
  .object({
    provider: z.string().min(1).optional(),
    model: z.string().min(1),
    size: z.string().regex(IMAGE_SIZE_PATTERN).default('1024x1024'),
    /** Por petición; la API de imágenes tarda mucho más que un chat. */
    timeoutMs: z.number().int().positive().default(180_000),
  })
  .strict();

export type ImageGenerationConfig = z.infer<typeof ImageGenerationSchema>;

const ProviderConfigSchema = z.object({
  type: z.literal('openai-compatible'),
  baseUrl: z.string().url(),
  /**
   * Modelo de arranque. Vacío (o ausente) = se resuelve contra `GET /models`:
   * `chat` abre el selector, `run`/`init` exigen `--model` salvo que el
   * provider exponga uno solo. Basta con `baseUrl` + `apiKey`.
   */
  model: z.string().default(''),
  apiKey: z.string().default(''),
  /**
   * Ventana de contexto del provider. Opcional: si falta se usa la que
   * `/models` declare para el modelo activo y, si no declara ninguna,
   * `DEFAULT_CONTEXT_WINDOW`. Explícita, gana a lo descubierto.
   */
  contextWindow: z.number().int().positive().optional(),
  /** Ajustes por modelo (id exacto); ganan a los del provider. */
  models: z
    .record(
      z
        .object({
          contextWindow: z.number().int().positive().optional(),
          /** Precio propio del modelo: en una pasarela cada modelo cuesta lo suyo. */
          pricing: PricingSchema.optional(),
          /**
           * M15 — el modelo ve imágenes (computer use en la caja). Solo
           * declarada: ni se descubre por `/models` ni se sondea. Ausente → sin
           * visión, y las tools `screen_*` no se ofrecen.
           */
          vision: ModelVisionSchema.optional(),
          /**
           * Cuánto razona el modelo antes de contestar: viaja como
           * `reasoning_effort` en todas las peticiones a él. Ausente → no se
           * manda y decide el backend, que en un modelo local suele ser no
           * razonar. Solo declarado: hay servidores que rechazan el campo.
           */
          reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
        })
        .strict(),
    )
    .optional(),
  /**
   * Timeouts de inactividad del cliente en ms (§12.3); `0` desactiva. Por
   * defecto 120 s hasta las cabeceras y 300 s sin recibir nada del cuerpo, que
   * cubre el procesado de un prompt largo en un modelo local.
   */
  timeouts: z
    .object({
      headersMs: z.number().int().nonnegative().optional(),
      idleMs: z.number().int().nonnegative().optional(),
    })
    .strict()
    .optional(),
  /**
   * Caché de prompt del backend (`providers/cache.ts`). Cada clave sustituye a
   * lo que Stratum asume por el tipo de backend; sin la sección, solo se activa
   * lo que se sabe que ese backend acepta. `usage` y `automaticPrefix` son
   * informativas; las otras tres cambian la petición:
   *  - `cacheKey`: envía `prompt_cache_key` con el id de sesión (OpenAI);
   *  - `explicitBreakpoints`: marca el prompt con `cache_control` (Anthropic
   *    a través de una pasarela compatible);
   *  - `sessionAffinity`: envía `session_id` con el id de sesión (SGLang).
   */
  cache: z
    .object({
      usage: z.boolean().optional(),
      automaticPrefix: z.boolean().optional(),
      explicitBreakpoints: z.boolean().optional(),
      cacheKey: z.boolean().optional(),
      sessionAffinity: z.boolean().optional(),
    })
    .strict()
    .optional(),
  /**
   * Precio del provider en USD por millón de tokens (UX-3). Sin él, el coste
   * de los turnos queda sin definir (`undefined`), nunca a 0 ni estimado. Los
   * `models.<id>.pricing` ganan a este.
   */
  pricing: PricingSchema.optional(),
});

const McpServerObject = z.object({
  name: z.string(),
  /** Requerido cuando no se define `package`; ignorado como ejecutable cuando `package` sí se define. */
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  /**
   * Paquete npm a instalar en la carpeta gestionada (`mcp.installDir`).
   * Cuando se define, Stratum instala el paquete una sola vez en
   * `<installDir>/<server>/` y lanza el binario resuelto con `node`
   * directamente, evitando el coste de resolución de `npx` en cada arranque
   * (§12.8). `command`/`args` se ignoran como ejecutable: `args` se conserva
   * y se pasa al binario resuelto. Formato: `nombre`, `nombre@version` o
   * `@scope/nombre@version` (pinear versión es lo recomendado).
   */
  package: z.string().optional(),
  /** Timeout de arranque por server en ms (§12.8, opción 3). */
  startupTimeout: z.number().int().positive().default(15000),
  /**
   * Timeout de cada llamada a una tool de este server en ms. Antes mandaba el
   * default del dispatcher (30 s) y cortaba las tools MCP lentas.
   */
  toolTimeout: z.number().int().positive().default(120000),
  /**
   * M22 — server MCP remoto por Streamable HTTP, en vez de `command`/`package`.
   * **Solo en `companion.mcp.servers`** (un server de `mcp.servers` con `url`
   * no valida). `https`, o `http` solo con `allowPrivate`; sin credenciales en
   * la URL. Ver `tools/mcp/http-fetch.ts`.
   */
  url: z.string().optional(),
  /**
   * M22 — cabecera de autenticación del server HTTP. El valor sale de la
   * variable de entorno `env` del proceso que aloja la sesión (el daemon),
   * nunca de la config: `<header>: <scheme> <valor>` (`scheme: ""` = el valor
   * tal cual). Sin la variable, el server no conecta.
   */
  auth: z
    .object({
      env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'nombre de variable de entorno'),
      header: z.string().default('Authorization'),
      scheme: z.string().default('Bearer'),
    })
    .strict()
    .optional(),
  /**
   * M22 — el server HTTP vive en la red de la persona (loopback, LAN): sin
   * esto, solo se alcanzan direcciones públicas. Link-local y metadatos, nunca.
   */
  allowPrivate: z.boolean().optional(),
});

const needsCommand = {
  message: "Se requiere 'command' cuando no se define 'package'",
  path: ['command'],
};
const hasCommand = (s: { package?: string; command?: string }): boolean =>
  s.package !== undefined || (s.command !== undefined && s.command.length > 0);

type McpServerShape = z.infer<typeof McpServerObject>;

/** Cabeceras que el transporte o HTTP fijan: la de autenticación no puede ser una. */
const RESERVED_AUTH_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'accept',
  'accept-encoding',
  'connection',
  'transfer-encoding',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

/** Valida la parte de transporte de un server del `companion` (stdio o HTTP). */
function checkCompanionTransport(s: McpServerShape, ctx: z.RefinementCtx): void {
  if (s.url === undefined) {
    if (!hasCommand(s)) ctx.addIssue({ code: z.ZodIssueCode.custom, ...needsCommand });
    for (const key of ['auth', 'allowPrivate'] as const) {
      if (s[key] !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `'${key}' solo vale con 'url' (MCP por HTTP)`,
        });
      }
    }
    return;
  }
  for (const key of ['command', 'package', 'env'] as const) {
    if (s[key] !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `'${key}' no vale con 'url': un server es por stdio o por HTTP`,
      });
    }
  }
  if (s.args.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['args'],
      message: "'args' no vale con 'url'",
    });
  }
  let url: URL;
  try {
    url = new URL(s.url);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'URL no válida' });
    return;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'solo http o https' });
  } else if (url.protocol === 'http:' && s.allowPrivate !== true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['url'],
      message: '\'http\' solo con "allowPrivate": true (un server en tu red); fuera de ella, https',
    });
  }
  if (url.username !== '' || url.password !== '') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['url'],
      message: "sin credenciales en la URL: usa 'auth' con una variable de entorno",
    });
  }
  if (url.hash !== '') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['url'],
      message: 'sin fragmento (#) en la URL',
    });
  }
  if (s.auth) {
    const header = s.auth.header.toLowerCase();
    if (!/^[a-z0-9-]+$/.test(header) || RESERVED_AUTH_HEADERS.has(header)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['auth', 'header'],
        message: `cabecera no válida para autenticar: ${s.auth.header}`,
      });
    }
  }
}

const McpServerSchema = McpServerObject.superRefine((s, ctx) => {
  for (const key of ['url', 'auth', 'allowPrivate'] as const) {
    if (s[key] !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: 'MCP por HTTP solo en companion.mcp.servers (config global)',
      });
    }
  }
  if (!hasCommand(s)) ctx.addIssue({ code: z.ZodIssueCode.custom, ...needsCommand });
});

/**
 * M17 — un conector del `companion` (`companion.mcp.servers`): un server MCP
 * como cualquier otro, más las tools que **solo leen** (`readOnlyTools`, por
 * su nombre en el server). Esas no piden confirmación; el resto actúa fuera de
 * la caja y se confirma cada vez (o con una concesión temporal). M22: también
 * por HTTP (`url`, `auth`, `allowPrivate`).
 */
const CompanionMcpServerSchema = McpServerObject.extend({
  readOnlyTools: z.array(z.string().min(1)).default([]),
}).superRefine(checkCompanionTransport);

/**
 * Host del inventario SSH (Hito 9, §12.14). Un alias del `ssh.hosts` de
 * `.stratumrc.json` es todo lo que el LLM ve: nunca manipula credenciales.
 */
const SSHHostSchema = z.object({
  host: z.string(),
  port: z.number().int().positive().default(22),
  user: z.string(),

  // --- Auth: al menos uno requerido (validado en el superRefine de abajo) ---
  /** Ruta al fichero de clave privada. `~` se expande al home del usuario. */
  privateKey: z.string().optional(),
  /** Passphrase de la clave privada. Prefijo `env:<VAR>` o valor literal. */
  passphrase: z.string().optional(),
  /**
   * Autenticar contra el ssh-agent del sistema (`SSH_AUTH_SOCK` en POSIX,
   * named pipe de OpenSSH o Pageant en Windows). No confundir con agent
   * forwarding (reenviar el agente al host remoto), no soportado en v1.
   */
  useAgent: z.boolean().optional(),
  /** Password. Prefijo `env:<VAR>` o valor literal (no recomendado). */
  password: z.string().optional(),

  // --- Topología ---
  /** Alias de otro host del inventario usado como bastión. Profundidad máx. 2. */
  jumpHost: z.string().optional(),

  // --- Verificación de host key ---
  /**
   * `tofu` (default): la primera conexión pregunta y persiste en
   * `~/.stratum/known_hosts.json`; después verifica en silencio.
   * `strict`: exige `hostKeyHash` y rechaza cualquier discrepancia.
   * `insecure`: sin verificación (solo lab); emite warning al conectar.
   */
  hostKeyPolicy: z.enum(['tofu', 'strict', 'insecure']).default('tofu'),
  /** Fingerprint pinneado (`SHA256:<base64>`). Requerido con `strict`. */
  hostKeyHash: z.string().optional(),

  // --- Seguridad operacional ---
  /**
   * Requerir confirmación del usuario en TODOS los `exec` sobre este host,
   * sea cual sea el comando. Es la defensa real en producción: la detección
   * de patrones destructivos es una red blanda y trivialmente evasible.
   */
  confirmAll: z.boolean().default(false),

  // --- Timeouts y salida ---
  /** ms para establecer la conexión SSH. */
  connectTimeout: z.number().int().positive().default(10000),
  /** ms por defecto para cada comando (override por tool call). */
  commandTimeout: z.number().int().positive().default(30000),
  /** Tope de stdout+stderr en bytes (override por tool call). */
  maxBytes: z
    .number()
    .int()
    .positive()
    .default(256 * 1024),
});

const SSHConfigSchema = z
  .object({
    hosts: z.record(z.string(), SSHHostSchema).default({}),
    /**
     * Obsoleto desde el Hito 16: alias de `tools.auditLog`. El loader lo migra
     * dentro de cada capa de config antes de fusionarlas. Sin default, para que
     * la migración distinga «no puesto» de «puesto a true».
     */
    auditLog: z.union([z.boolean(), z.string()]).optional(),
  })
  .superRefine((cfg, ctx) => {
    for (const [alias, host] of Object.entries(cfg.hosts)) {
      if (!host.privateKey && !host.useAgent && !host.password) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['hosts', alias],
          message: `El host "${alias}" no declara ningún método de autenticación. Define privateKey, useAgent o password.`,
        });
      }
      if (host.hostKeyPolicy === 'strict' && !host.hostKeyHash) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['hosts', alias, 'hostKeyHash'],
          message: `El host "${alias}" usa hostKeyPolicy "strict" pero no define hostKeyHash.`,
        });
      }

      // Cadena de jump hosts: alias existente, sin ciclos y profundidad máx. 2
      // (§12.14). Se valida aquí para que un ciclo no cuelgue el pool en runtime.
      const seen = new Set<string>([alias]);
      let current = host.jumpHost;
      let depth = 0;
      while (current !== undefined) {
        if (seen.has(current)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['hosts', alias, 'jumpHost'],
            message: `Ciclo de jumpHost detectado en "${alias}" → "${current}".`,
          });
          break;
        }
        const next = cfg.hosts[current];
        if (!next) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['hosts', alias, 'jumpHost'],
            message: `El host "${alias}" declara jumpHost "${current}", que no existe en ssh.hosts.`,
          });
          break;
        }
        if (++depth > 2) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['hosts', alias, 'jumpHost'],
            message: `La cadena de jumpHost de "${alias}" excede la profundidad máxima de 2.`,
          });
          break;
        }
        seen.add(current);
        current = next.jumpHost;
      }
    }
  });

/**
 * Diagnósticos LSP tras editar (encargo UX-2b). Opt-in: con `enabled` en
 * `false` no se arranca ningún language server.
 */
const LspServerSchema = z
  .object({
    /** Si falta, se toma del preset del mismo nombre. */
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    /** Extensiones que atiende, con punto (`.ts`). Si faltan, las del preset. */
    extensions: z.array(z.string().min(1)).optional(),
    env: z.record(z.string(), z.string()).default({}),
    initializationOptions: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const LspConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Espera máxima de diagnósticos por edición. */
    timeoutMs: z.number().int().positive().default(3000),
    /** Espera máxima del `initialize` del servidor. */
    startupTimeoutMs: z.number().int().positive().default(15000),
    /** Cuántos diagnósticos se anexan al resultado de la tool. */
    maxDiagnostics: z.number().int().positive().default(20),
    /** Umbral mínimo: `error` solo errores; `warning` errores y avisos. */
    severity: z.enum(['error', 'warning']).default('error'),
    /**
     * Por nombre de preset (`"typescript": {}`) o completo (`command`, `args`…).
     * Se valida aquí lo que el `LspManager` no podría arreglar al arrancar: un
     * nombre sin preset necesita comando, y todo servidor necesita extensiones.
     */
    servers: z.record(z.string().min(1), LspServerSchema).default({}),
  })
  .strict()
  .superRefine((lsp, ctx) => {
    for (const [name, server] of Object.entries(lsp.servers)) {
      const preset = LSP_PRESETS[name];
      if (!server.command && !preset) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['servers', name, 'command'],
          message: `lsp.servers.${name}: "${name}" no es un preset conocido; declara su command.`,
        });
      }
      const extensions = server.extensions ?? preset?.extensions ?? [];
      if (extensions.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['servers', name, 'extensions'],
          message: `lsp.servers.${name}: declara al menos una extensión (con punto, \`.foo\`).`,
        });
      }
      for (const ext of extensions) {
        if (!ext.startsWith('.')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['servers', name, 'extensions'],
            message: `lsp.servers.${name}.extensions: "${ext}" debe empezar por punto.`,
          });
        }
      }
    }
  });

/**
 * Hito 17 — entorno de infraestructura (§3 de `Orientacion-Infraestructura.md`).
 * Agrupa targets por patrón y les da reglas propias: el mismo comando es trivial
 * en el portátil y catastrófico en `ssh:prod-db`. Solo cuenta lo que MUTA: un
 * comando read-only nunca queda restringido por un entorno.
 */
const EnvironmentSchema = z.object({
  /**
   * Globs sobre la etiqueta del target (`local`, `ssh:<alias>`): `*` cualquier
   * secuencia, `?` un carácter, sin distinguir mayúsculas. Si un target encaja
   * en varios entornos, gana el de `tier` más alto.
   */
  match: z.array(z.string().min(1)).min(1),
  /** Criticidad: pinta el badge (rojo en `production`) y fija los defaults de abajo. */
  tier: z.enum(['production', 'staging', 'development']).default('development'),
  /**
   * `allow`: los cambios no piden confirmación (salvo `confirmAll` del host o
   * `--deny-destructive`). `ask`: la de siempre, por patrón destructivo.
   * `confirm-always`: TODO cambio pide confirmación, y ni el allow-all de
   * sesión ni `--allow-destructive` la levantan. Default: `confirm-always` en
   * `production`, `ask` en el resto.
   */
  policy: z.enum(['allow', 'ask', 'confirm-always']).optional(),
  /**
   * Nada cambia en este entorno fuera de un plan aprobado: los comandos
   * read-only siguen permitidos (para investigar) y un cambio escala a modo plan.
   */
  requirePlan: z.boolean().default(false),
  /** Solo observación en este entorno, siempre: cualquier cambio se rechaza. */
  readOnly: z.boolean().default(false),
  /**
   * `typed`: para confirmar hay que teclear el alias del target. `simple`: S/N.
   * Default: `typed` con `confirm-always`, `simple` con el resto.
   */
  confirmation: z.enum(['typed', 'simple']).optional(),
});

/**
 * Hito 17 — perfil de sesión (§10.5): qué tools ve la sesión raíz. Mismo
 * formato de `allowedTools` que los perfiles de agente, más globs (`mcp__*`).
 */
const SessionProfileSchema = z.object({
  description: z.string().optional(),
  /** `null` o ausente = todas. Admite `*` (p. ej. `mcp__*`). */
  allowedTools: z.array(z.string().min(1)).nullable().optional(),
  /** Tools ocultas aunque `allowedTools` las admita. */
  hiddenTools: z.array(z.string().min(1)).default([]),
});

/**
 * Modelo de una función de memoria de sesión (M11). `same` reutiliza el
 * provider o el modelo de la sesión; un alias de provider usa **sus**
 * credenciales, nunca las del provider principal.
 */
const MemoryModelSchema = z.object({
  provider: z.string().min(1).default('same'),
  model: z.string().min(1).default('same'),
});

/**
 * UX-1 — ajustes del sistema de snapshots (deshacer por turno). El resto de
 * parámetros (dónde vive el repo en la sombra, límites por lotes) no son
 * configurables: son invariantes del módulo, no gustos del usuario.
 */
export const SnapshotsConfigSchema = z.object({
  /** Interruptor maestro. Default `true`: deshacer es una red de seguridad. */
  enabled: z.boolean().default(true),
  /**
   * Ficheros de más de este tamaño no entran en los snapshots (no se pueden
   * deshacer); el turno los lista como `skipped`. Default 2 MiB.
   */
  maxFileBytes: z
    .number()
    .int()
    .positive()
    .default(2 * 1024 * 1024),
  /**
   * Días que se conservan los turnos en el registro de la sesión. Al abrir una
   * sesión se purgan los más viejos y, si se borró algo, se lanza un `git gc`
   * en segundo plano. `0` no purga nunca.
   */
  retentionDays: z.number().int().min(0).default(7),
  /**
   * Techo por invocación de git del almacén (`git add`, `write-tree`, `gc`…).
   * El snapshot va en el camino crítico del turno: un git colgado (repo enorme,
   * disco de red, antivirus) dejaría al agente esperando. Al agotarse, los
   * snapshots se desactivan para la sesión y el turno sigue. Default 20 s.
   */
  timeoutMs: z.number().int().positive().default(20_000),
  /**
   * Tope de candidatos por snapshot. Por encima, la sesión se desactiva con un
   * warning en vez de recorrer un proyecto entero (monorepos, `node_modules`
   * sin ignorar, un home por error). Default 20 000.
   */
  maxFiles: z.number().int().positive().default(20_000),
});

/** Nombre de la caja: forma parte del nombre del contenedor y del volumen (`stratum-box-<n>`). */
export const BOX_NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;

/**
 * M13 — la caja: un contenedor que gestiona Stratum (`src/box/`), target
 * `container:<name>` de `exec`. **Solo cuenta la sección de la config global**:
 * el loader la quita de una capa de proyecto, porque elegir la imagen o la red
 * de la caja no puede depender de un repo clonado.
 */
export const BoxConfigSchema = z
  .object({
    /**
     * `exec` admite `container:<name>` en las sesiones. Default `false`: sin
     * opt-in el target ni se anuncia. El ciclo de vida (`stratum box …`) no
     * depende de esto.
     */
    enabled: z.boolean().default(false),
    name: z
      .string()
      .regex(BOX_NAME_RE, 'nombre de caja: minúsculas, dígitos y "-", hasta 31')
      .default('box'),
    /** `auto`: Podman si está y responde; si no, Docker. */
    runtime: z.enum(['auto', 'podman', 'docker']).default('auto'),
    /** Imagen propia. Ausente: la de Stratum (`stratum-box:<versión>`), construida en local. */
    image: z.string().min(1).optional(),
    /**
     * Salida a la red. Default `true`: sin red el navegador de la caja no sirve.
     * `false` crea la caja con `--network none`. Cambiarlo recrea la caja en el
     * siguiente `box start`, sin borrar su home.
     */
    network: z.boolean().default(true),
    /**
     * M15 — la imagen trae escritorio virtual (Xvfb en `:99`, `xdotool`,
     * ImageMagick): sin él no hay tools `screen_*`. Ausente: sí con la imagen
     * de Stratum, no con una propia (`image`), que tiene que declararlo.
     */
    desktop: z.boolean().optional(),
    /**
     * M23 — el daemon arranca la caja al arrancar él (lo mismo que `box start`,
     * una vez; sin runtime todavía, reintenta unos minutos). Default `false`:
     * arrancar contenedores sin que se pida cambia el comportamiento.
     */
    autostart: z.boolean().default(false),
  })
  .strict();

/** ¿Tiene escritorio la caja configurada? (M15: de él dependen las tools `screen_*`). */
export function boxHasDesktop(box: z.infer<typeof BoxConfigSchema>): boolean {
  return box.desktop ?? box.image === undefined;
}

/**
 * M25 — voz: notas de voz transcritas en local con Canary-1B-v2 (`src/voice/`).
 * **Solo cuenta la sección de la config global**, como `box`: el modelo pesa
 * ~4 GB en `~/.stratum/models/` y el dispositivo lo elige la persona, no un repo.
 *
 * El idioma sale de aquí y **nunca se detecta solo**: con el idioma fijado,
 * Canary no traduce al inglés lo que oye cuando hay ruido de fondo.
 */
export const VoiceConfigSchema = z
  .object({
    /** Notas de voz del asistente. Apagado por defecto: el modelo se descarga aparte. */
    enabled: z.boolean().default(false),
    /** Idioma de Canary (`voice.language`). Nunca se detecta solo. */
    language: z.enum(CANARY_LANGUAGES).default('es'),
    /**
     * `auto` (WebGPU y, si no se puede, CPU con un aviso), `gpu` (sin reserva) o
     * `cpu`. DirectML no se usa nunca.
     */
    device: z.enum(['auto', 'gpu', 'cpu']).default('auto'),
    /** Minutos sin uso antes de cerrar el worker y devolver la memoria de la GPU. */
    idleUnloadMinutes: z.number().int().min(1).max(1440).default(10),
  })
  .strict();

/** `voice` tal como queda tras el schema. */
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>;

/** Gramática de un id de plugin (la de los perfiles): minúsculas, dígitos y `-`. */
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * PL1 — plugins en proceso (`src/plugins/`). **Solo cuenta la sección de la
 * config global**: una de proyecto se ignora (cargar código de un repo clonado
 * necesita la confianza de proyecto de PL4). Ver `CLI-DOC/Plugins-Implementacion.md`.
 */
export const PluginsConfigSchema = z.object({
  /** `false` no carga ninguno (como `--no-plugins`). */
  enabled: z.boolean().default(true),
  /** Plazo de cada handler. Un `tool.before` que lo vence veta la llamada. */
  hookTimeoutMs: z.number().int().positive().default(5_000),
  /** Plazo del `setup` de cada plugin. Vencido, el plugin no se carga. */
  setupTimeoutMs: z.number().int().positive().default(10_000),
  /**
   * Tope conjunto de los `tool.before` de un lote de llamadas. Agotado, las que
   * quedan se vetan (falla cerrado): N plugins no retrasan la primera
   * confirmación N × `hookTimeoutMs` por llamada. Default 15 s (tres handlers
   * con su plazo entero).
   */
  batchTimeoutMs: z.number().int().positive().default(15_000),
  /** Por id: `path` a un entry `.js`/`.mjs`/`.ts`; `enabled: false` desactiva uno descubierto. */
  entries: z
    .record(
      z.string().regex(PLUGIN_ID_RE, 'id de plugin: minúsculas, dígitos y "-", hasta 32'),
      z
        .object({
          path: z.string().min(1).optional(),
          /** Paquete npm instalado explícitamente con stratum plugin add. */
          package: z.string().min(1).optional(),
          enabled: z.boolean().optional(),
          options: z.record(z.unknown()).optional(),
        })
        .strict(),
    )
    .default({}),
});

export const StratumConfigSchema = z.object({
  /**
   * Versión del formato del fichero (15.6, `config/schema-version.ts`). Ausente
   * equivale a 1. El loader rechaza una versión mayor que la soportada antes de
   * llegar aquí; declararla en el schema evita que Zod la descarte al reescribir.
   */
  schemaVersion: z.number().int().positive().optional(),

  provider: z
    .object({
      default: z.string(),
      providers: z.record(ProviderConfigSchema),
    })
    .optional(),

  memory: z
    .object({
      projectFile: z.string().default('./STRATUM.md'),
      globalFile: z.string().default('~/.stratum/STRATUM.md'),
      /**
       * Memoria de decisiones **del proyecto**: relativas, se anclan a la raíz
       * del worktree al cargar la config (`anchorMemoryPaths`). El asistente usa
       * la suya, global (`buildAssistantConfig`).
       */
      decisionsFile: z.string().default('./.stratum/memory/decisions.json'),
      vectorDb: z.string().default('./.stratum/memory/vectors.db'),
      embeddingModel: z.string().default('Xenova/all-MiniLM-L6-v2'),
      /**
       * Dimensión del vector de embeddings del modelo activo.
       * 384 para all-MiniLM-L6-v2 (default). Ajustar si se cambia de modelo.
       */
      embeddingDimension: z.number().int().positive().default(384),
      retrievalTopK: z.number().int().positive().default(5),
      embeddingWarmup: z.boolean().default(false),
      /**
       * Endpoint HTTP OpenAI-compatible para generar embeddings (Ollama, vLLM,
       * llama.cpp, LiteLLM…). Cuando se define, se intenta primero con
       * fast-fail y se cae a `@xenova` local si el endpoint no responde
       * (patrón provider-agnostic). Si se omite, se usa siempre el ONNX local.
       */
      embeddingEndpoint: z
        .object({
          url: z.string().url(),
          model: z.string().default(''),
          apiKey: z.string().default(''),
        })
        .optional(),
      /**
       * Extracción automática de decisiones en background tras cada respuesta
       * del agente (además de la tool `store_decision`). Usa el LLM activo.
       */
      autoExtract: z.boolean().default(true),
      /**
       * Modelo del provider por defecto para la extracción automática. Si se
       * omite, o con otro provider activo, el modelo de la sesión.
       */
      extractionModel: z.string().optional(),
      /**
       * Umbral de similitud coseno (0–1) para considerar dos decisiones
       * duplicadas al persistir y para filtrar resultados de recuperación.
       */
      similarityThreshold: z.number().min(0).max(1).default(0.9),
      /**
       * M19 — índice inyectado: lista pequeña y autogenerada de lo que se
       * recuerda (títulos, y resúmenes en las memorias con secciones) que entra
       * en el system prompt al empezar la sesión. `maxTokens` es su tope propio,
       * aparte del de `STRATUM.md`; lo que no cabe se cuenta, no se recorta.
       */
      index: z
        .object({
          enabled: z.boolean().default(true),
          maxTokens: z.number().int().min(50).max(4000).default(400),
        })
        .default({}),
      /**
       * M19 fase 5 — *dreaming*: una pasada que revisa la memoria contra las
       * conversaciones recientes de su ámbito y **propone** cambios
       * (`proposals.json`); nunca escribe la memoria. Manda contenido de las
       * conversaciones al modelo, así que un provider distinto del de la sesión
       * y fuera de esta máquina exige `allowRemote`. Topes: `maxInputTokens`
       * por pasada y `maxTokensPerDay` por día (los tokens que reporta el
       * backend; si no los reporta, se cuenta el tope de entrada de la pasada).
       */
      dreaming: z
        .object({
          model: MemoryModelSchema.default({}),
          allowRemote: z.boolean().default(false),
          maxInputTokens: z.number().int().min(500).max(100_000).default(6000),
          maxTokensPerDay: z.number().int().positive().default(60_000),
          maxProposals: z.number().int().min(1).max(20).default(8),
          ttlDays: z.number().int().min(1).max(90).default(14),
          /**
           * Aplicar solas, tras la pasada, las correcciones y retiradas claras:
           * con evidencia y sobre un recuerdo de la extracción automática
           * (`memory/dreaming/auto-apply.ts`). Quedan en el historial y se
           * deshacen. Lo demás sigue siendo una propuesta.
           */
          autoApply: z.boolean().default(true),
          /**
           * Pasada automática del daemon (apagada por defecto). `every` usa el
           * horario de las rutinas (`6h`, `1d` o cron en hora local); `targets`
           * son las memorias globales a revisar (la de un proyecto no tiene
           * quien la lance). Solo propone, como una pasada manual; el daemon
           * ocioso no se mantiene vivo por ella.
           */
          schedule: z
            .object({
              enabled: z.boolean().default(false),
              every: z.string().min(2).default('1d'),
              targets: z
                .array(z.enum(['companion', 'assistant']))
                .min(1)
                .default(['companion']),
            })
            .default({}),
        })
        .default({}),
      /**
       * M11 — memoria **de sesión**: lo que el agente sabe de turnos antiguos de
       * una conversación que ya no entran literalmente en su contexto. Es de esa
       * conversación y de nadie más: nunca se promociona a `decisions.json` ni a
       * `STRATUM.md`, y no la ve otra sesión. Hoy la usan las sesiones alojadas
       * en el daemon (las que tienen un `ConversationStore`); el resto sigue
       * con la compresión de `agent.compression*`.
       */
      session: z
        .object({
          enabled: z.boolean().default(true),
          /**
           * Modelo que extrae hechos, decisiones, restricciones y tareas de lo
           * que se compacta. `same` = el provider/modelo de la sesión. Otro
           * provider recibe **contenido de la conversación**: ver `allowRemote`.
           */
          extractor: MemoryModelSchema.default({}),
          /** Modelo que mantiene el resumen narrativo. Mismo contrato que `extractor`. */
          summarizer: MemoryModelSchema.default({}),
          /**
           * Frontera de privacidad: un provider de memoria distinto del de la
           * sesión y que no está en esta máquina (no loopback) solo se usa con
           * `allowRemote: true`. Sin ello la compactación no se hace (se avisa)
           * en vez de mandar la conversación a otro sitio sin decirlo.
           */
          allowRemote: z.boolean().default(false),
          /** Fracción del presupuesto de entrada a partir de la que se compacta. */
          compactAt: z.number().min(0.2).max(0.95).default(0.7),
          /** Fracción del presupuesto de entrada que se busca tras compactar. */
          targetContext: z.number().min(0.1).max(0.9).default(0.45),
          /** Plazo de cada llamada del extractor o del resumen. */
          timeoutMs: z.number().int().positive().default(120_000),
        })
        .default({}),
    })
    .default({}),

  /**
   * M11 — presupuesto del contexto activo (lo que recibe el modelo en cada
   * llamada), en tokens. Lo que no se escribe sale de la ventana real del
   * modelo (`router.contextWindow`): `auto` no es un número fijo.
   */
  context: z
    .object({
      /** Tope de la ventana usable; `auto` = la del modelo. */
      maxTokens: z.union([z.literal('auto'), z.number().int().positive()]).default('auto'),
      /** Reservado para la respuesta. Por defecto, el 15 % de la ventana, entre 1 024 y 8 192. */
      reserveOutput: z.number().int().positive().optional(),
      /** Topes por capa. Por defecto, una fracción del presupuesto de entrada con un máximo. */
      recent: z.object({ maxTokens: z.number().int().positive().optional() }).default({}),
      sessionMemory: z.object({ maxTokens: z.number().int().positive().optional() }).default({}),
      projectMemory: z.object({ maxTokens: z.number().int().positive().optional() }).default({}),
      globalMemory: z.object({ maxTokens: z.number().int().positive().optional() }).default({}),
    })
    .default({}),

  tools: z
    .object({
      confirmDestructive: z.boolean().default(true),
      bashTimeout: z.number().int().positive().default(30000),
      /**
       * Hito 13 — comando de tests del proyecto (`npm test`, `pytest -q`…).
       * Cuando se declara, se registra la tool de control `test_evidence` y el
       * system prompt gana el bloque `# Testing discipline` con el ciclo TDD
       * estricto. Vacío (default) → ninguna de las dos cosas: exigir evidencia
       * sin un comando que ejecutar solo invita al modelo a inventarla.
       */
      testCommand: z.string().default(''),
      webSearch: z
        .object({
          /**
           * 'meta' (default): DuckDuckGo siempre + Tavily si hay API key,
           * con merge, dedupe y re-rank (RRF). 'duckduckgo'/'tavily' fuerzan
           * un único motor. 'brave'/'serpapi' reservados (no implementados).
           */
          backend: z.enum(['meta', 'duckduckgo', 'tavily', 'brave', 'serpapi']).default('meta'),
          apiKey: z.string().default(''),
          tavilyApiKey: z.string().default(''),
          maxResults: z.number().int().positive().max(20).default(10),
        })
        .default({}),
      webFetch: z
        .object({
          /**
           * Hosts que `web_fetch` puede alcanzar aunque resuelvan a una
           * dirección privada, de loopback o link-local (bloqueadas por
           * defecto contra SSRF). `host` o `host:puerto`, con `*.` como
           * comodín de subdominio: `["localhost:3000", "*.corp.example"]`.
           */
          allowHosts: z.array(z.string()).default([]),
        })
        .default({}),
      /**
       * Navegador del agente (`src/browser/`): un Edge/Chrome/Chromium ya
       * instalado, headless, manejado por CDP. Solo lo tienen el agente de
       * código y el asistente. `executable` y `allowHosts` solo cuentan en la
       * config global: un repo no apunta el navegador a otro binario ni amplía
       * lo que se abre sin preguntar.
       */
      browser: z
        .object({
          /** `false` retira las tools `browser_*`. */
          enabled: z.boolean().default(true),
          /** Ruta del navegador; sin ella se busca en las rutas conocidas. */
          executable: z.string().min(1).optional(),
          /** Hosts (`host` o `host:puerto`, `*.` comodín) que cuentan como locales. */
          allowHosts: z.array(z.string()).default([]),
          /** Minutos sin uso antes de cerrar el navegador (se vuelve a abrir al usarlo). */
          idleMinutes: z.number().int().positive().max(1440).default(15),
        })
        .default({}),
      destructivePatterns: z
        .array(z.string())
        .default([
          'rm',
          'rmdir',
          'dd',
          'mkfs',
          'format',
          'DROP',
          'DELETE',
          'truncate',
          'shred',
          'wipefs',
        ]),
      /**
       * Hito 11 — capa 2 de las guardas: mapa `clave → allow|confirm|block`
       * sobre comandos conocidos (ver `tools/guards.ts` → GUARDED_COMMANDS).
       * Lo que se pone aquí SUSTITUYE la acción por defecto de esa clave.
       * `block` es absoluto: no lo levantan `--allow-destructive` ni el
       * allow-all de sesión. `confirm` sí cede ante ellos, como cualquier otra
       * confirmación destructiva. La capa 1 (hard-deny) no es configurable.
       */
      guardedCommands: z
        .record(z.enum(['allow', 'confirm', 'confirm-always', 'block']))
        .default({}),
      /**
       * Hito 11 — capa 3: rutas que dejan de pedir confirmación aunque encajen
       * con los patrones sensibles del nivel `confirm` (.env, secrets/, .npmrc).
       * NUNCA levanta el nivel `blocked` (claves, credenciales, llaveros).
       */
      sensitivePathAllowlist: z.array(z.string()).default([]),
      /**
       * Hito 16 — bytes de stdout+stderr que `exec` conserva en el target
       * `local`. Pasado el límite se descarta el resto pero el proceso termina
       * con normalidad (en SSH, `ssh.hosts.<alias>.maxBytes` lo mata, §12.14).
       */
      execMaxBytes: z
        .number()
        .int()
        .positive()
        .default(1024 * 1024),
      /**
       * Hito 16 — auditoría de todo comando ejecutado, en cualquier target.
       * `true` → `~/.stratum/logs/exec-audit.jsonl`; string → ruta; `false` → off.
       * `ssh.auditLog` se acepta como alias obsoleto (lo migra el loader).
       */
      auditLog: z.union([z.boolean(), z.string()]).default(true),
      /**
       * Jobs en segundo plano (`exec` con `background: true`, `jobs/manager.ts`).
       * Solo en el target `local`, y solo mientras dura la sesión: al cerrar
       * Stratum los que sigan vivos se cancelan con todo su árbol de procesos.
       */
      jobs: z
        .object({
          /** `false` retira `background` de `exec` y las tools de jobs. */
          enabled: z.boolean().default(true),
          /** Jobs corriendo a la vez en una sesión. */
          maxRunning: z.number().int().positive().default(8),
          /** Jobs terminados que se recuerdan (con su salida); los más antiguos se olvidan. */
          maxRetained: z.number().int().positive().default(50),
          /** Caracteres de salida que se conservan por job: pasado el límite se descarta lo más antiguo. */
          maxOutputChars: z.number().int().positive().default(1_000_000),
          /** Caracteres de salida que se conservan entre todos los jobs de la sesión. */
          maxTotalOutputChars: z.number().int().positive().default(8_000_000),
          /** Caracteres que `get_job_output` devuelve si no se pide otra cosa, y su máximo por llamada. */
          readChars: z.number().int().positive().default(8000),
          maxReadChars: z.number().int().positive().default(24_000),
          /** Tiempo máximo de un job si `exec` no trae `timeout`. Al vencer se mata y queda `failed`. */
          maxRuntimeMs: z
            .number()
            .int()
            .positive()
            .default(30 * 60 * 1000),
          /** Tope de `waitMs` en `get_job_status` / `get_job_output`. */
          maxWaitMs: z.number().int().positive().default(60_000),
          /**
           * Qué puede hacer un subagente con jobs que no creó él: `own` (nada),
           * `read` (ver estado y salida) o `manage` (también cancelarlos). El
           * agente principal siempre ve y cancela los de su sesión.
           */
          subagentAccess: z.enum(['own', 'read', 'manage']).default('own'),
        })
        .default({}),
      /**
       * Hito 16 — redacción de secretos en la salida de las tools. El núcleo
       * (claves privadas, Authorization, tokens con formato conocido) no se
       * puede desactivar; aquí solo se AÑADEN valores literales a tachar.
       */
      redaction: z
        .object({
          extraPatterns: z
            .array(
              z.object({
                value: z.string().min(4).max(512),
                // Va dentro de la marca `[redacted: <reason>]`: sin corchetes ni
                // saltos de línea, o la marca dejaría de reconocerse como tal.
                reason: z
                  .string()
                  .min(1)
                  .max(80)
                  .regex(/^[^[\]\r\n]+$/, 'reason cannot contain brackets or line breaks'),
              }),
            )
            .max(50)
            .default([])
            // Un motivo que contenga un valor protegido (el suyo o el de otra
            // entrada) o que tenga forma de secreto haría de su marca un escondite.
            .superRefine((entries, ctx) => {
              const values = entries.map((e) => e.value);
              entries.forEach((entry, i) => {
                const problem = unsafeReasonProblem(entry.reason, values);
                if (problem) {
                  ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [i, 'reason'],
                    message: problem,
                  });
                }
              });
            }),
        })
        .default({}),
    })
    .default({}),

  mcp: z
    .object({
      servers: z.array(McpServerSchema).default([]),
      heartbeatInterval: z.number().int().positive().default(30000),
      /**
       * Política de arranque (§12.8, opción 3):
       *  - 'lazy' (default): en `chat` los servers se conectan en background
       *    sin bloquear el arranque de la UI; las tools se registran a medida
       *    que cada server queda listo.
       *  - 'eager': `chat` espera a que todos los servers conecten antes de
       *    mostrar el prompt (tools garantizadas en el primer turno).
       * `stratum run` (one-shot) siempre espera, acotado por `startupTimeout`.
       */
      startup: z.enum(['eager', 'lazy']).default('lazy'),
      /**
       * Carpeta gestionada donde se instalan los servers con `package`
       * (opción 2). Se crea automáticamente si no existe.
       */
      installDir: z.string().default('~/.stratum/mcp'),
      /**
       * Si un server con `package` no está instalado, instalarlo
       * automáticamente en el primer arranque. Si es `false`, se requiere
       * ejecutar `stratum mcp install` manualmente.
       */
      autoInstall: z.boolean().default(true),
      /**
       * M17 — tools MCP declaradas de solo lectura, por server: `{ "<server>":
       * ["<tool>", …] }`. Las lee `callEffects` (read-only, modo plan,
       * confirmación): sin declarar, una tool MCP cuenta como mutante sin
       * target. Solo de la config global: un repo no decide qué es inocuo.
       */
      readOnlyTools: z.record(z.array(z.string().min(1))).optional(),
    })
    .default({}),

  /**
   * M17 — conectores del agente embebido `companion` (el de Stratum Dot): su
   * propia lista de servers MCP, aislada de `mcp.servers` (que el `companion`
   * nunca carga). Solo de la config global.
   */
  companion: z
    .object({
      mcp: z.object({ servers: z.array(CompanionMcpServerSchema).default([]) }).default({}),
    })
    .default({}),

  logging: z
    .object({
      /**
       * Nivel base de log: trace|debug|info|warn|error|silent.
       * Sobrescribible con `--log-level`, `STRATUM_LOG_LEVEL` o `--debug`.
       */
      level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'silent']).default('info'),
      /** Salida legible y coloreada a stderr (en `chat` se eleva a warn+ para no romper Ink). */
      stderr: z.boolean().default(true),
      /** Redacta secretos (apiKey, Authorization, tokens…) antes de escribir cualquier log. */
      redact: z.boolean().default(true),
      file: z
        .object({
          /** Persistir logs en JSON Lines. Default off; `--debug`/`STRATUM_LOG_FILE=1` lo activan. */
          enabled: z.boolean().default(false),
          /** Carpeta del fichero `stratum.jsonl`. */
          dir: z.string().default('~/.stratum/logs'),
          /** Tamaño máximo antes de rotar (bytes). */
          maxBytes: z
            .number()
            .int()
            .positive()
            .default(5 * 1024 * 1024),
          /** Ficheros rotados a conservar (`.1`…`.N`). */
          maxFiles: z.number().int().positive().default(5),
        })
        .default({}),
    })
    .default({}),

  agent: z
    .object({
      maxIterations: z.number().int().positive().default(50),
      maxToolRetries: z.number().int().positive().default(3),
      toolErrorFormat: z.enum(['xml', 'json']).default('xml'),
      compressionKeepRounds: z.number().int().positive().default(6),
      compressionThreshold: z.number().min(0.1).max(1).default(0.8),
      compressorModel: z.string().optional(),
      /** Timeout del resumen LLM de la compresión (§12.4). */
      compressionTimeoutMs: z.number().int().positive().default(120_000),
      /**
       * El resumen de la compresión en línea manda el historial tal cual (mismo
       * system, tools y mensajes que el loop) con la instrucción al final, para
       * que un backend con caché de prefijo lo sirva casi todo de caché, y solo
       * cuando deja menos fuera de caché que el digest. Opt-in hasta medirlo con
       * eval en un backend real (decisiones.md, «Orden del prompt»). No aplica a
       * la memoria de sesión de M11.
       */
      compressionReusePrefix: z.boolean().default(false),
    })
    .default({}),

  /**
   * Multi-agente (Hito 8, §12.16). Solo ajustes globales del subsistema: los
   * perfiles en sí son ficheros sueltos en `~/.stratum/agents/<name>.md` o
   * `<projectRoot>/.stratum/agents/<name>.md`, no van aquí.
   */
  agents: z
    .object({
      /** Perfil usado cuando `delegate_task` no especifica uno. */
      defaultProfile: z.string().default('general'),
      /** Subagentes concurrentes máximos. 8A=1 (secuencial); 8C permite >1. */
      maxConcurrency: z.number().int().positive().default(1),
      /**
       * Días que se conservan los registros de `.stratum/subagents/` (8B endurecido).
       * `chat` purga al arrancar lo que lleve más sin tocarse; `0` lo desactiva.
       */
      subagentRetentionDays: z.number().int().nonnegative().default(30),
      /**
       * Tiempo máximo de un subagente en ms, para los perfiles que no declaran
       * `budget.timeoutMs`. `0` quita el límite: solo lo paran sus iteraciones,
       * la cancelación del usuario o el fin del turno.
       */
      subagentTimeoutMs: z
        .number()
        .int()
        .nonnegative()
        .default(30 * 60 * 1000),
      /** Iteraciones máximas de un subagente, para los perfiles sin `budget.maxIterations`. */
      subagentMaxIterations: z.number().int().positive().default(50),
    })
    .default({}),

  /**
   * Registro de skills (Hito 12). Las skills en sí son ficheros sueltos
   * (`<dir>/<nombre>/SKILL.md`), como los perfiles: aquí solo va el
   * interruptor y dónde se materializa el índice.
   */
  /**
   * Traza de sesión (`src/trace/`): un JSONL por sesión con cada paso del
   * agente —entrada, llamadas al modelo, tools, subagentes— que alimenta el
   * visor de `/auditor` y `stratum auditor`. La escribe el runtime, nunca el modelo.
   */
  trace: z
    .object({
      /** `false` → no se graba nada y `/auditor` no tiene qué mostrar. */
      enabled: z.boolean().default(true),
      dir: z.string().default('~/.stratum/traces'),
      /** Días que se conservan las trazas; `chat` purga al arrancar. `0` desactiva. */
      retentionDays: z.number().int().min(0).default(30),
      /** Tope por cadena guardada (el contenido va completo y redactado hasta aquí). */
      maxFieldChars: z.number().int().min(1_000).default(200_000),
      /**
       * M15 (A6) — guardar junto a la traza las capturas de pantalla de la caja
       * (`<id>.shots/<sha256>.png`) para verlas en el auditor. Default `false`:
       * la traza solo lleva sus metadatos. Son imágenes sin redactar, así que
       * **solo se lee de la config global** (el loader la quita de un proyecto).
       */
      screenshots: z.boolean().default(false),
    })
    .default({}),

  skills: z
    .object({
      /** `false` → no se escanea nada y el bloque `# Skills` no se inyecta. */
      enabled: z.boolean().default(true),
      /**
       * Fichero donde se materializa la tabla de skills descubiertas. Relativo
       * al cwd. Se reescribe solo cuando cambia el fingerprint del conjunto.
       */
      registryFile: z.string().default('./.stratum/skill-registry.md'),
      /**
       * Skills de serie (las del paquete): `true` todas, `false` ninguna, o la
       * lista de las que se cargan. Una skill del usuario o del proyecto con el
       * mismo nombre la sustituye igualmente.
       */
      builtin: z.union([z.boolean(), z.array(z.string())]).default(true),
    })
    .default({}),

  /**
   * Forma del system prompt (§3 de `gentle-pi`). `guides` decide si los bloques
   * largos de disciplina (`# Work routing`, `# Testing discipline`) viajan
   * inline en cada petición o se materializan en ficheros que el agente lee
   * bajo demanda siguiendo un puntero.
   *
   * El default es `inline` a propósito: seguir un puntero exige que el modelo
   * decida abrir un fichero antes de trabajar, y un modelo pequeño no lo hace —
   * se queda sin la disciplina en vez de ahorrarse el contexto. Con un modelo
   * capaz y una ventana ajustada, `pointers` quita ~90 líneas de cada petición.
   */
  prompt: z
    .object({
      guides: z.enum(['inline', 'pointers']).default('inline'),
      /** Directorio donde se materializan las guías. Relativo al cwd. */
      guidesDir: z.string().default('./.stratum/guides'),
    })
    .default({}),

  /**
   * UX-1 — deshacer por turno con snapshots en un git en la sombra
   * (`src/snapshots/`). El repo de la sombra vive en `~/.stratum/snapshots/<id>/`;
   * el `.git` del usuario nunca se toca. Solo se activa si el cwd está dentro
   * de un repo git y `enabled` es `true`.
   */
  snapshots: SnapshotsConfigSchema.default({}),

  /**
   * Inventario SSH (Hito 9, §12.14). Deliberadamente **opcional** y sin
   * `.default({})`: si no hay sección `ssh`, las tools SSH no se registran en
   * el `ToolRegistry` y el LLM no las ve.
   */
  ssh: SSHConfigSchema.optional(),

  /** M13 — la caja (target `container:<name>`). Solo de la config global. */
  box: BoxConfigSchema.default({}),

  /**
   * M25 — voz: notas transcritas en local con Canary-1B-v2. Solo de la config
   * global (el modelo pesa ~4 GB y el dispositivo lo elige la persona).
   */
  voice: VoiceConfigSchema.default({}),

  /**
   * Generación de imágenes del asistente (tool `generate_image`). Opcional y
   * sin default: sin sección la tool no se registra. Solo declarada (como la
   * visión de M15): `/models` no dice qué modelo genera imágenes. Solo de la
   * config global.
   */
  imageGeneration: ImageGenerationSchema.optional(),

  /**
   * M18 — canales externos del `companion`. Aquí solo se enciende: el token y
   * los chats emparejados viven en `~/.stratum/daemon/telegram.json`, en la
   * carpeta privada del daemon (`channels/telegram/store.ts`). Solo de la
   * config global.
   */
  channels: z
    .object({
      telegram: z
        .object({ enabled: z.boolean().default(false) })
        .strict()
        .default({}),
    })
    .strict()
    .default({}),

  /**
   * Diagnósticos LSP tras editar (encargo UX-2b). `enabled: false` por defecto:
   * sin opt-in no se arranca ningún language server y `edit_file`/`write_file`
   * se comportan como siempre.
   */
  lsp: LspConfigSchema.default({}),

  /**
   * Aspecto de la TUI de `chat`. `background` es el color de fondo que se pide
   * al terminal (OSC 11) mientras corre y que se le devuelve al salir;
   * `terminal` deja el suyo. `verbosity` es el detalle con que se cierran los
   * turnos; lo fija `/verbosity <nivel>`.
   */
  tui: z
    .object({
      background: z
        .union([z.literal('terminal'), z.string().regex(/^#[0-9a-fA-F]{6}$/)])
        .default('#000000'),
      theme: z.enum(['classic', 'ocean', 'orchid', 'light']).default('classic'),
      verbosity: z.enum(['compact', 'standard', 'verbose']).default('standard'),
    })
    .default({}),

  /**
   * Hito 17 — entornos con blast radius (§3 y §11.2 de la orientación).
   * Opcional y sin default: sin sección, ninguna regla nueva se aplica.
   */
  environments: z
    .record(
      z
        .string()
        .regex(
          /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/,
          'nombre de entorno: letras, dígitos, - y _ (máx. 32)',
        ),
      EnvironmentSchema,
    )
    .optional(),

  /**
   * Hito 17 — perfil de la sesión (§10.5). `auto` = `full` si hay
   * infraestructura a la vista (inventario `ssh`, o `kubectl`/`docker`/`podman`
   * en el PATH) y `code` si no. `profiles` define perfiles propios o
   * sobrescribe los integrados (`code`, `infra`, `full`).
   */
  session: z
    .object({
      profile: z.string().min(1).default('auto'),
      profiles: z
        .record(
          z
            .string()
            .regex(/^[a-z][a-z0-9_-]{0,31}$/, 'nombre de perfil: minúsculas, dígitos, - y _')
            .refine((n) => n !== 'auto', "'auto' está reservado"),
          SessionProfileSchema,
        )
        .default({}),
      /**
       * Días que se conservan los planes de `.stratum/plans/`. `chat` purga al
       * arrancar los que lleven más sin tocarse, salvo los que una sesión guardada
       * todavía puede reanudar. `0` lo desactiva.
       */
      planRetentionDays: z.number().int().nonnegative().default(30),
    })
    .default({}),

  /**
   * `stratumd` (PRD de Stratum Dot, M2): el plano de control local. Solo lo lee
   * `stratum daemon`, y solo de la config **global**: el daemon no pertenece a
   * ningún proyecto.
   */
  daemon: z
    .object({
      /**
       * Minutos sin sesiones vivas ni operaciones en curso tras los que el
       * daemon se apaga solo. `0` = nunca. Que no haya clientes conectados no
       * cuenta: una sesión viva mantiene vivo al daemon.
       */
      idleExitMinutes: z.number().min(0).max(100_000).default(0),
      /** Eventos de estado que se conservan por sesión para reenviar tras una reconexión. */
      eventBuffer: z.number().int().min(16).max(100_000).default(2000),
      /** Sesiones vivas a la vez. Abrir otra más contesta `UNAVAILABLE`. */
      maxSessions: z.number().int().min(1).max(256).default(16),
      /**
       * La CLI (`chat`, `run`) arranca el daemon si no hay ninguno, para
       * publicar en él su sesión. Con `false` (default) solo publica si ya hay
       * uno en marcha; en ningún caso depende de él para ejecutar.
       */
      autoStart: z.boolean().default(false),
      /**
       * Minutos que el daemon conserva una sesión de la CLI cuyo proceso dejó
       * de estar conectado y no se sabe si sigue vivo. `0` = sin plazo.
       */
      detachedTtlMinutes: z.number().min(0).max(100_000).default(10),
      /**
       * Minutos que espera una aprobación, una tanda de preguntas o un plan
       * que **nadie tiene delante** (una sesión alojada en el daemon, o una de
       * la CLI sin terminal) antes de resolverse en negativo: denegar, omitir,
       * rechazar. `0` = sin plazo. Con una terminal delante nunca caduca.
       */
      approvalTimeoutMinutes: z.number().min(0).max(100_000).default(10),
      /**
       * M11 — las sesiones del daemon (conversación, memoria de sesión, estado
       * del contexto y ajustes) se guardan en `~/.stratum/daemon/sessions/` y
       * se recuperan al reiniciar. Nunca se guardan claves, entorno ni handles.
       */
      persistSessions: z.boolean().default(true),
    })
    .default({}),

  /**
   * Stratum Desktop (D2). La CLI no lo lee: vive aquí porque la config es
   * compartida y así un `.stratumrc.json` con esta sección sigue validando.
   * Desde M12 lo lee Desktop por su cuenta, en solo lectura (`prefs.rs`).
   */
  desktop: z
    .object({
      /**
       * **Sin efecto desde M12** (se acepta para no invalidar configs): era la
       * cola de turnos del sidecar de Desktop. Ahora cada sesión es del daemon
       * y tiene un run a la vez (D4, 15.15).
       */
      maxConcurrentTurns: z.number().int().min(1).max(8).default(2),
      /**
       * Notificaciones del sistema (D6): al terminar una respuesta que ha
       * tardado al menos `minSeconds` con la ventana sin foco (o en una
       * conversación que no es la visible), y cuando el agente espera una
       * confirmación o una respuesta del usuario en esas mismas condiciones.
       */
      notifications: z
        .object({
          enabled: z.boolean().default(true),
          minSeconds: z.number().min(0).max(3600).default(10),
        })
        .default({}),
      /**
       * Atajo global que trae la ventana al frente (D6), con la gramática de
       * Tauri (`CommandOrControl+Shift+Space`). Cadena vacía: sin atajo.
       */
      globalHotkey: z
        .string()
        .max(64)
        .default(DEFAULT_GLOBAL_HOTKEY)
        .superRefine((value, ctx) => {
          if (value.trim() === '') return;
          const parsed = parseAccelerator(value);
          if (!parsed.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.error });
        }),
      /**
       * Actualizaciones de la app (D7): al conectar, Desktop pregunta a GitHub
       * Releases si hay una versión nueva y la ofrece (nunca se instala sola).
       * Con `false` solo se busca desde Ajustes.
       */
      updates: z
        .object({
          autoCheck: z.boolean().default(true),
        })
        .default({}),
      /** Espacios de trabajo por conversación del modo Chat. */
      workspaces: z
        .object({
          /**
           * Raíz de las carpetas de las conversaciones del asistente. Por
           * defecto `~/.stratum/desktop/workspaces`. Cualquier ruta absoluta
           * (p. ej. otro disco); `~/` se expande. Una relativa, la raíz de una
           * unidad o el propio home se rechazan al abrir Desktop y se usa el
           * default.
           */
          root: z.string().optional(),
          /** Tope por fichero subido (16.3). */
          maxFileMB: z.number().positive().max(4096).default(25),
          /** Tope de un workspace entero: subidas + lo que genere el agente (16.3). */
          maxWorkspaceMB: z.number().positive().max(65536).default(250),
          /**
           * Retención de las carpetas de conversación (la aplica Desktop, no el
           * daemon: `stratum-desktop/src-tauri/src/retention.rs`). Días sin uso
           * tras los que la carpeta se archiva como `<id>.tar.gz`; `0` no
           * archiva nunca.
           */
          compressAfterDays: z.number().min(0).max(3650).default(7),
          /**
           * Días sin uso tras los que se eliminan los ficheros (la conversación
           * sigue legible); `0` no elimina nunca. Default: 150 (cinco meses).
           */
          deleteAfterDays: z.number().min(0).max(3650).default(150),
        })
        .refine((w) => w.maxWorkspaceMB >= w.maxFileMB, {
          message: 'desktop.workspaces.maxWorkspaceMB no puede ser menor que maxFileMB',
        })
        .refine(
          (w) =>
            w.compressAfterDays === 0 ||
            w.deleteAfterDays === 0 ||
            w.deleteAfterDays > w.compressAfterDays,
          {
            message:
              'desktop.workspaces.deleteAfterDays tiene que ser mayor que compressAfterDays (o 0 para no purgar)',
          },
        )
        .default({}),
    })
    .default({}),

  plugins: PluginsConfigSchema.default({}),
});

export type StratumConfig = z.infer<typeof StratumConfigSchema>;
export type PluginsConfig = z.infer<typeof PluginsConfigSchema>;
export type BoxConfig = z.infer<typeof BoxConfigSchema>;
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;
/** Lo que se escribe en disco: `model` y `contextWindow` pueden omitirse. */
export type ProviderConfigInput = z.input<typeof ProviderConfigSchema>;
/** Precio de un provider/modelo, en USD por millón de tokens (UX-3). */
export type ProviderPricing = z.infer<typeof PricingSchema>;
export type McpServer = z.infer<typeof McpServerSchema>;
export type SSHHostConfig = z.infer<typeof SSHHostSchema>;
export type SSHConfig = z.infer<typeof SSHConfigSchema>;
export type EnvironmentConfig = z.infer<typeof EnvironmentSchema>;
export type LspConfig = z.infer<typeof LspConfigSchema>;
export type LspServerConfig = z.infer<typeof LspServerSchema>;
export type SessionProfileConfig = z.infer<typeof SessionProfileSchema>;
export type SnapshotsConfig = z.infer<typeof SnapshotsConfigSchema>;
