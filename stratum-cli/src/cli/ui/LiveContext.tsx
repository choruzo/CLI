import React from 'react';
import { Box, Text } from 'ink';
import type { StratumAgent } from '../../agent/core.js';
import { formatCount } from './telemetry-format.js';
import { theme } from './theme.js';

/** Se recalcula al cambiar el presupuesto, sin un reloj ni una lectura por token. */
export function LiveContext({
  agent,
  used,
  max,
  estimated,
}: {
  agent: StratumAgent;
  used: number;
  max: number;
  estimated: boolean;
}) {
  const report = React.useMemo(
    () => agent.getContextReport(),
    [agent, used, max, agent.model, agent.toolCallCount],
  );
  const b = report.breakdown;
  const memory = b.projectMemory + b.globalMemory + b.sessionMemory;
  const threshold = report.sessionMemory ? report.budget.compactAt : agent.compressionThreshold;
  const ratio = max > 0 ? used / max : 0;
  const filled = Math.min(16, Math.max(0, Math.round(ratio * 16)));
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text wrap="truncate-end">
        <Text color={theme.accentBright} bold>
          Contexto{' '}
        </Text>
        <Text color={ratio >= threshold ? theme.warning : theme.success}>{'━'.repeat(filled)}</Text>
        <Text color={theme.borderMedium}>{'━'.repeat(16 - filled)}</Text>
        <Text color={theme.textPrimary}>
          {' '}
          {estimated ? '~' : ''}
          {formatCount(used)} / {formatCount(max)}{' '}
        </Text>
        <Text color={theme.textMuted}>
          · {report.sessionMemory ? 'compacta' : 'comprime'} al {Math.round(100 * threshold)}%
        </Text>
      </Text>
      <Text color={theme.textMuted} wrap="truncate-end">
        Sistema ~{formatCount(b.system)} · tools ~{formatCount(b.tools)} · memoria ~
        {formatCount(memory)} · chat ~{formatCount(b.recent)}
      </Text>
    </Box>
  );
}
