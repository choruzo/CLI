/** Nombres compartidos por el filtro de sesión, el plan, los efectos y las tarjetas. */
export const OBSERVATION_TOOLS = [
  'sys_inspect',
  'net_probe',
  'service_status',
  'log_query',
  'container_inspect',
  'k8s_inspect',
] as const;
export type ObservationTool = (typeof OBSERVATION_TOOLS)[number];
export const DIAGNOSIS_TOOL = 'diagnosis';

export function isObservation(name: string): name is ObservationTool {
  return (OBSERVATION_TOOLS as readonly string[]).includes(name);
}

/** Comparte entre el indicador de la sesión y el incidente el contexto leído
 * por la herramienta, nunca el contexto que el modelo esperaba encontrar. */
export function workloadLabel(tool: string, output: string): string | undefined {
  if (tool !== 'container_inspect' && tool !== 'k8s_inspect') return;
  try {
    const { engine, context, namespace } = JSON.parse(output.split('\n', 1)[0]!);
    if (typeof context !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_./:@-]{0,199}$/.test(context))
      return;
    if (tool === 'container_inspect') {
      if (engine === 'docker' || engine === 'podman') return engine + '/' + context;
    } else if (
      engine === 'kubernetes' &&
      typeof namespace === 'string' &&
      /^[a-z0-9-]{1,63}$/.test(namespace)
    ) {
      return engine + '/' + context + '/' + namespace;
    }
  } catch {
    // Una respuesta truncada o redactada puede no conservar los metadatos.
  }
}
