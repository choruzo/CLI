import { useEffect, useMemo, useState } from 'react';
import { filterCommands, filterProfiles, type SessionCommand } from './session-commands.js';
import { listReferenceFiles, referenceAtEnd, referenceMatches } from './file-references.js';

/** La misma paleta en la pantalla inicial y durante la conversación. */
export function usePalette(
  input: string,
  enabled: boolean,
  profiles: { name: string; description: string }[],
  commands: SessionCommand[],
  busy = false,
): SessionCommand[] {
  const query =
    enabled && (!input.trimStart().startsWith('/') || input.trimStart().startsWith('/plan '))
      ? referenceAtEnd(input)
      : null;
  const searching = query !== null;
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    if (!searching) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void listReferenceFiles(process.cwd(), controller.signal).then((result) => {
        if (!controller.signal.aborted) setFiles(result);
      });
    }, 60);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searching]);
  const matches = useMemo(
    () => (query === null ? [] : referenceMatches(files, query)),
    [files, query],
  );
  if (!enabled) return [];
  if (query !== null) return [...(busy ? [] : filterProfiles(input, profiles)), ...matches];
  return filterCommands(input, commands);
}
