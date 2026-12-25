/**
 * Lo que la confirmación de una tool forzada (M27) destaca antes de sus
 * argumentos: lo que cambia qué se está aprobando y se pierde entre el YAML.
 * Lo escribe Stratum, nunca el modelo ni el conector. Puro.
 */
export type ForcedNotice = (tool: string, input: unknown) => string | null;

const NOTICES: Record<string, ForcedNotice> = {
  'home-assistant': (tool, input) =>
    tool === 'ha_proponer_automatizacion' &&
    (input as { habilitada?: unknown } | null)?.habilitada === true
      ? '⚠ Se crea ya ACTIVADA: actuará sola en cuanto la apruebes.'
      : null,
};

export function forcedNoticeOf(connectorId: string): ForcedNotice | undefined {
  return NOTICES[connectorId];
}
