/**
 * Tipos de los ajustes editables (`src-tauri/src/settings.rs`). Sin imports: lo
 * que el lado nativo manda al webview, ya con los secretos enmascarados. El
 * nivel de cada clave (A libre, B con confirmación nativa) lo decide Rust; aquí
 * solo se pinta.
 */

/** A: libre. B: pide la ventana de confirmación nativa. */
export type SettingsLevel = 'A' | 'B';

/** Qué hay que reiniciar para que un cambio surta efecto. */
export type SettingsRestart = 'session' | 'daemon' | 'app';

export type SettingsKind =
  | 'bool'
  | 'enum'
  | 'int'
  | 'number'
  | 'text'
  | 'url'
  | 'secret'
  | 'autoInt'
  | 'alias'
  | 'color'
  | 'path'
  /** Sí, no o sin definir. */
  | 'optBool'
  | CollectionKind;

/** Una lista o un mapa: se cambia con una `SettingsOp`, de elemento en elemento. */
export type CollectionKind = 'list' | 'addList' | 'guards' | 'redaction' | 'models';

/** Un secreto: si está y de dónde sale. Nunca su valor. */
export interface SecretView {
  set: boolean;
  /** Si es `${VAR}`: el nombre de la variable (no es secreto). */
  envVar: string | null;
}

export type SettingsValue = string | number | boolean | null;

/** Un comando vigilado y a qué se puede endurecer. */
export interface GuardRule {
  key: string;
  label: string;
  action: string;
  stricter: string[];
}

/** Los ajustes de un modelo concreto. */
export interface ModelRow {
  id: string;
  contextWindow: number | null;
  /** Coordenadas con las que señala en una imagen; `null`: no ve imágenes. */
  vision: string | null;
  reasoningEffort: string | null;
  priced: boolean;
}

/** Lo que hay en una lista o un mapa. De la redacción, solo los motivos. */
export type SettingsCollection =
  | { type: 'list'; items: string[] }
  | { type: 'guards'; rules: GuardRule[] }
  | { type: 'redaction'; reasons: string[] }
  | { type: 'models'; models: ModelRow[] };

/** Un cambio en una lista o un mapa. Cuál se admite lo decide el lado nativo. */
export type SettingsOp =
  | { add: string }
  | { remove: string }
  | { guard: string; action: string }
  | { value: string; reason: string }
  | { set: { id: string; contextWindow: number | null; vision: string | null; reasoningEffort: string | null } };

export interface SettingsField {
  path: string;
  label: string;
  hint: string;
  kind: SettingsKind;
  options: string[];
  min: number | null;
  max: number | null;
  level: SettingsLevel;
  /** El valor efectivo; `null` en un secreto. */
  value: SettingsValue;
  default: SettingsValue;
  isDefault: boolean;
  restart: SettingsRestart;
  secret: SecretView | null;
  /** Una lista o un mapa: lo que hay (`value` va a `null`). */
  collection: SettingsCollection | null;
  /** Por qué no se puede editar aquí, si es el caso. */
  locked: string | null;
  /** El fichero la fija y se puede quitar, para volver al valor por defecto. */
  resettable: boolean;
}

export interface SettingsSection {
  id: string;
  title: string;
  intro: string;
  fields: SettingsField[];
}

export interface SettingsProvider {
  alias: string;
  isDefault: boolean;
  baseUrl: string | null;
  model: string;
  contextWindow: number | null;
  apiKey: SecretView;
  /** Los campos con más de un tramo (`timeouts.idleMs`); sin definir, no están. */
  advanced: Record<string, SettingsValue>;
  models: SettingsCollection | null;
  /** Por qué los ajustes por modelo no se editan aquí. */
  modelsLocked: string | null;
}

/** Cómo se pinta y de qué nivel es cada campo de un provider. */
export interface ProviderFieldMeta {
  /** La clave desde el provider: `baseUrl`, `timeouts.idleMs`, `models`… */
  name: string;
  label: string;
  hint: string;
  kind: SettingsKind;
  min: number | null;
  max: number | null;
  level: SettingsLevel;
  /** Es opcional: si está puesto, se puede quitar. */
  resettable: boolean;
}

export interface SettingsCliOnly {
  title: string;
  /** Hay algo definido en el fichero. Nunca se dice qué. */
  present: boolean;
}

export interface SettingsView {
  configPath: string;
  state: 'ready' | 'readOnly';
  reason: string | null;
  /** `ok` · `missing` · `outdated` · `broken` · `newer`. */
  cli: string;
  defaultProvider: string | null;
  providers: SettingsProvider[];
  providerFields: ProviderFieldMeta[];
  sections: SettingsSection[];
  cliOnly: SettingsCliOnly[];
}

export interface SettingsChange {
  view: SettingsView;
  /** `false`: ya valía eso, no se escribió nada. */
  changed: boolean;
  restart: SettingsRestart | null;
}

export interface NewProviderInput {
  alias: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  makeDefault: boolean;
}

/** Lo que hay que decir para que un cambio surta efecto. */
export const RESTART_NOTES: Record<SettingsRestart, string> = {
  session: 'Se aplica en las sesiones nuevas.',
  daemon:
    'Para que se aplique, reinicia el daemon: `stratum daemon stop` (Desktop lo vuelve a arrancar al reconectar).',
  app: 'Vuelve a abrir Desktop para que se aplique.',
};
