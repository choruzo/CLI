/** PL5.5. Contrato de presentación para clientes de sesiones de código.
 * Los validadores y los manejadores nunca salen de la sesión. */
export type ExtensionAction =
  | { kind: 'catalog' }
  | { kind: 'panel'; id: string }
  | { kind: 'start'; name: string; args: string }
  | { kind: 'poll' | 'cancel'; token: string }
  | { kind: 'answer'; token: string; step: number; values: string[] };

export type ExtensionContent =
  | { type: 'text'; text: string }
  | { type: 'progress'; value: number; label?: string }
  | { type: 'table'; columns: string[]; rows: string[][] }
  | { type: 'log' | 'diff'; lines: string[] };

export type ExtensionDialog =
  | { kind: 'select' | 'multiSelect'; title: string; options: string[] }
  | { kind: 'confirm'; title: string }
  | {
      kind: 'form';
      title: string;
      fields: { label: string; value: string; required: boolean; error?: string }[];
    }
  | { kind: 'show'; title: string; content: ExtensionContent };

export type ExtensionView =
  | {
      kind: 'catalog';
      panels: { id: string; plugin: string; title: string; refreshInterval: number }[];
      commands: { name: string; plugin: string; description: string }[];
    }
  | { kind: 'panel'; id: string; content: ExtensionContent }
  | { kind: 'running'; token: string; plugin: string; progress?: { label: string; value: number } }
  | { kind: 'dialog'; token: string; plugin: string; step: number; dialog: ExtensionDialog }
  | { kind: 'done'; text?: string; prompt?: string };
