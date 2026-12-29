import { z } from 'zod';

export const sshTargetSchema = z.string().regex(/^ssh:[\w.-]{1,160}$/);
export const unitSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_@.-]{0,87}\.service$/);
export const topologySchema = z
  .object({
    nodes: z
      .array(z.object({ target: sshTargetSchema, unit: unitSchema.optional() }).strict())
      .min(2)
      .max(4),
    links: z.array(z.object({ from: sshTargetSchema, to: sshTargetSchema }).strict()).max(12),
  })
  .strict()
  .refine(({ nodes, links }) => {
    const targets = new Set(nodes.map((n) => n.target));
    return (
      targets.size === nodes.length &&
      links.every(({ from, to }) => from !== to && targets.has(from) && targets.has(to))
    );
  });
export type Topology = z.infer<typeof topologySchema>;

export function sshMentions(request: string) {
  const targets = Array.from(
    request.replaceAll('->', ' → ').matchAll(/\bssh:([\w.-]{1,160})/gi),
    (m) => 'ssh:' + m[1]!.replace(/\.+$/, ''),
  );
  return [...new Set(targets.filter((t) => t.length > 4))];
}

/** Solo sintaxis literal del turno humano. La mera enumeración de equipos
 * autoriza a compararlos pero no establece una arista ni su dirección. */
export function declaredTopology(
  request: string,
  targets: readonly string[],
): Topology | undefined {
  if (targets.length < 2 || targets.length > 4) return;
  request = request.replaceAll('->', ' → ');
  const mentions = [
    ...request.matchAll(
      /(?:\b([A-Za-z0-9][A-Za-z0-9_@.-]{0,87}\.service)\s+(?:en|on|at)\s+)?\bssh:([\w.-]{1,160})(?:\s*\(\s*([A-Za-z0-9][A-Za-z0-9_@.-]{0,87}\.service)\s*\))?/gi,
    ),
  ];
  const units = new Map<string, string>();
  const links: Topology['links'] = [];
  let previous: { target: string; end: number } | undefined;
  for (const match of mentions) {
    const target = 'ssh:' + match[2]!.replace(/\.+$/, '');
    if (!targets.includes(target) || (match[1] && match[3] && match[1] !== match[3])) return;
    const unit = match[1] ?? match[3];
    if (unit) {
      if (units.has(target) && units.get(target) !== unit) return;
      units.set(target, unit);
    }
    if (
      previous &&
      previous.target !== target &&
      /^\s*(?:depende\s+de|depends\s+on|->|→)\s*$/i.test(
        request.slice(previous.end, match.index),
      ) &&
      !links.some((l) => l.from === previous!.target && l.to === target)
    )
      links.push({ from: previous.target, to: target });
    previous = { target, end: match.index! + match[0].length };
  }
  // Una unidad sin asignación no se reparte entre varios hosts.
  const literals = [...request.matchAll(/\b[A-Za-z0-9][A-Za-z0-9_@.-]*\.service\b/gi)];
  if (literals.some((m) => ![...units.values()].includes(m[0]))) return;
  const parsed = topologySchema.safeParse({
    nodes: targets.map((target) => ({ target, unit: units.get(target) })),
    links,
  });
  return parsed.success ? parsed.data : undefined;
}

// Un asentimiento a consultar un grupo no invalida una exclusión literal.
// No lanzar triaje distribuido si hay prohibiciones o selectores no literales.
export function ambiguousHosts(request: string) {
  return /\b(?:excepto|except|salvo|menos|ignora|omit(?:e|ir)|exclude|skip|sin (?:acceder|tocar|consultar|revisar|leer)|no (?:accedas|toques|consultes|revises|leas|investigues)|do not (?:access|touch|check|read|investigate))\s+(?:(?:al?|el|the|host|servidor|en)\s+){0,3}ssh:|\bssh:[\w.-]*(?:[*[\]{}]|\?[\w.-])|\bssh:[\w.-]{161}/i.test(
    request,
  );
}
