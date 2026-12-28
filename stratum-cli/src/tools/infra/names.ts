/** Nombres compartidos por el filtro de sesión, el plan, los efectos y las tarjetas. */
export const OBSERVATION_TOOLS = [
  'sys_inspect',
  'net_probe',
  'service_status',
  'log_query',
] as const;
export type ObservationTool = (typeof OBSERVATION_TOOLS)[number];
export const DIAGNOSIS_TOOL = 'diagnosis';

export function isObservation(name: string): name is ObservationTool {
  return (OBSERVATION_TOOLS as readonly string[]).includes(name);
}
