/** Valores aceptados por la config y el cliente de Stratum. */
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** No inferir del id ni de include_reasoning: poder ver el razonamiento no
 * implica que el cliente pueda graduarlo. Una lista explícita manda. */
export function effortSupport(
  entry: Record<string, unknown>,
): { levels: ReasoningEffort[]; explicit: boolean } | undefined {
  const field = entry.reasoning_effort;
  const levels = [
    entry.supported_reasoning_efforts,
    entry.reasoning_efforts,
    entry.reasoning_effort_levels,
    field,
    field && typeof field === 'object' ? (field as { enum?: unknown }).enum : undefined,
  ].find(Array.isArray);
  if (levels)
    return { levels: REASONING_EFFORTS.filter((value) => levels.includes(value)), explicit: true };
  if (
    Array.isArray(entry.supported_parameters) &&
    entry.supported_parameters.includes('reasoning_effort')
  ) {
    return { levels: [...REASONING_EFFORTS], explicit: false };
  }
  return undefined;
}
