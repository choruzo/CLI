import type { AgentEvent } from './events.js';

/**
 * Prompt de `stratum init`, `/init` y `sessions.init`, y lo que comparten sus tres
 * sitios: componerlo, el segundo intento y saber si se escribió el fichero.
 *
 * Variables que el código reemplaza antes de enviarlo al agente:
 *   ${path}       — ruta absoluta del directorio raíz del proyecto
 *   $ARGUMENTS    — restricciones o foco adicionales del usuario (puede estar vacío)
 *
 * El agente recibe este prompt como mensaje de usuario y usa sus tools
 * (read_file, write_file, exec) para explorar el repo libremente.
 */
export const INITIALIZE_PROMPT = `Create or update \`STRATUM.md\` for the repository at \`\${path}\`.

The goal is a compact instruction file that helps future Stratum agent sessions avoid mistakes and ramp up quickly. Every line should answer: "Would an agent likely get this wrong without it?" If not, leave it out.

User-provided focus or constraints (honor these above all else):
$ARGUMENTS

## How to investigate

Use your tools to read the highest-value sources first:
- \`README*\`, root manifests (\`package.json\`, \`Cargo.toml\`, \`go.mod\`, \`pyproject.toml\`), workspace config, lockfiles
- build, test, lint, formatter, typecheck, and codegen config (\`tsconfig.json\`, \`Makefile\`, \`.eslintrc*\`, etc.)
- CI workflows (\`.github/workflows/\`)
- existing instruction files (\`STRATUM.md\`, \`AGENTS.md\`, \`CLAUDE.md\`, \`.cursorrules\`)

If the project structure is still unclear after reading config and docs, read a small number of representative source files to understand entrypoints, package boundaries, and execution flow.

Prefer executable sources of truth over prose. If docs conflict with scripts or config, trust the executable source.

## What to extract

Look for the highest-signal facts for an agent working in this repo:
- Exact developer commands, especially non-obvious ones (trust scripts over guesses)
- How to run a single test or focused verification step
- Required command order when it matters (e.g. \`generate -> build -> test\`)
- Monorepo or multi-package boundaries and real app entrypoints
- Toolchain quirks: generated code, migrations, build artifacts, special env loading, dev servers
- Testing quirks: fixtures, required services, flaky or expensive suites
- Important constraints from existing instruction files worth preserving

Good \`STRATUM.md\` content is usually hard-earned context that took reading multiple files to infer.

## Writing rules

Include only high-signal, repo-specific guidance:
- Exact commands and shortcuts the agent would otherwise guess wrong
- Architecture notes not obvious from filenames
- Conventions that differ from language or framework defaults
- Setup requirements, environment quirks, operational gotchas

Exclude generic software advice, obvious language conventions, speculative claims, or anything you could not verify from the files you read.

When in doubt, omit. Prefer short sections and bullets. If the repo is simple, keep the file short.

If \`STRATUM.md\` already exists at \`\${path}\`, read it first and improve it in place. Preserve verified useful guidance, delete fluff or stale claims, and reconcile with the current codebase.

## Asking the user

If something important cannot be settled by reading the repository — which of several entrypoints is the real one, which test command the team actually uses, whether a package is dead code — call the \`question\` tool ONCE with all your doubts at the same time (at most 4, with suggested options when they exist). Do not ask about anything you can verify by reading files, and do not ask twice: if there is no answer, pick the most reasonable assumption and state it in the file.

## Output

Write the complete \`STRATUM.md\` using the \`write_file\` tool at path \`\${path}/STRATUM.md\`. Start with a top-level \`#\` heading and use \`##\` sections for each topic. No preamble or explanation — just write the file.`;

/** El prompt con el directorio del proyecto y el foco del usuario puestos. */
export function initializePrompt(cwd: string, focus?: string): string {
  // Con función: un `$&` en la ruta o en el foco no es un patrón de reemplazo.
  return INITIALIZE_PROMPT.replaceAll('${path}', () => cwd).replaceAll(
    '$ARGUMENTS',
    () => focus?.trim() || '(none)',
  );
}

/** Para modelos pequeños que investigan y contestan con texto sin escribir el fichero. */
export function initializeRetryPrompt(cwd: string): string {
  return `You have not written the file yet. Based on your investigation so far, call the write_file tool NOW with the complete contents of STRATUM.md at path ${cwd}/STRATUM.md. Do not reply with text only — make the tool call.`;
}

const WRITE_TOOLS: ReadonlySet<string> = new Set(['write_file', 'edit_file']);

/**
 * Mira los eventos de los turnos de `/init` para saber si `STRATUM.md` se
 * escribió **de verdad** (el resultado de la tool, no lo que diga el modelo).
 */
export class StratumWriteWatch {
  private readonly attempts = new Set<string>();
  private wrote = false;
  private steered = false;
  private stop: string | null = null;

  observe(event: AgentEvent): void {
    if (event.type === 'tool_call_ready') {
      const path = (event.input as { path?: unknown }).path;
      if (WRITE_TOOLS.has(event.name) && String(path ?? '').includes('STRATUM.md')) {
        this.attempts.add(event.id);
      }
    } else if (event.type === 'tool_result') {
      if (this.attempts.has(event.id)) this.wrote = true;
    } else if (event.type === 'runtime_updates') {
      if (event.userMessages.length > 0) this.steered = true;
    } else if (event.type === 'done') {
      this.stop = event.stopReason;
    }
  }

  /** `STRATUM.md` se escribió o se editó. */
  get written(): boolean {
    return this.wrote;
  }

  /**
   * El modelo acabó (o agotó sus iteraciones) sin llegar a intentarlo: vale la pena
   * pedírselo otra vez. No si se canceló o falló, si alguien le escribió por el
   * medio, ni si la escritura se intentó y se denegó.
   */
  get shouldRetry(): boolean {
    if (this.attempts.size > 0 || this.steered) return false;
    return this.stop === 'stop' || this.stop === 'max_iterations';
  }
}
