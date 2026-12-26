/** Lista cerrada de archivos. Solo se configura desde la terminal. */
export const SOURCE_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

export function driveSources(value: string): Map<string, string> | null {
  const sources = new Map<string, string>();
  for (const pair of value.split(',')) {
    const parts = pair.trim().split('=');
    const [alias, id] = parts;
    if (
      parts.length !== 2 ||
      !alias ||
      !SOURCE_PATTERN.test(alias) ||
      sources.has(alias) ||
      !id ||
      !/^[a-zA-Z0-9_-]{1,200}$/.test(id) ||
      sources.size >= 30
    )
      return null;
    sources.set(alias, id);
  }
  return sources;
}
