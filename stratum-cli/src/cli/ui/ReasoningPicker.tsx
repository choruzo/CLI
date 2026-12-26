import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { StratumAgent } from '../../agent/core.js';
import { fetchModelInfos } from '../../providers/utils.js';
import { REASONING_EFFORTS, type ReasoningEffort } from '../../providers/reasoning.js';
import { SelectList } from './components/SelectList.js';
import { theme } from './theme.js';

interface Props {
  agent: StratumAgent;
  argument: string;
  onClose: (text?: string) => void;
}

export function ReasoningPicker({ agent, argument, onClose }: Props) {
  const config = agent.getActiveProviderConfig();
  const { model } = config;
  const configured = config.models?.[model]?.reasoningEffort;
  const current = agent.reasoningOverride;
  const title = agent.providerName + ' / ' + model;
  const [options, setOptions] = useState<{ levels: ReasoningEffort[]; explicit: boolean }>();
  const apply = (level: ReasoningEffort | 'default') => {
    if (config !== agent.getActiveProviderConfig()) {
      onClose('El modelo ha cambiado. Vuelve a abrir /reasoning.');
      return;
    }
    const next = level === 'default' ? undefined : level;
    agent.setReasoningEffort(next);
    onClose(
      'Razonamiento de ' +
        title +
        ': ' +
        (next ?? configured ?? 'por defecto del proveedor') +
        (next ? ' · solo esta sesión' : configured ? ' · configuración' : '') +
        '.',
    );
  };
  useInput((_key, key) => {
    if (!options && key.escape) onClose();
  });
  useEffect(() => {
    let active = true;
    if (!model) {
      onClose('Selecciona antes un modelo con /model.');
      return;
    }
    if (argument === 'default') {
      apply('default');
      return;
    }
    void fetchModelInfos(config.baseUrl, config.apiKey)
      .then(
        (infos) => infos.find((info) => info.id === model),
        () => undefined,
      )
      .then((info) => {
        if (!active) return;
        // El usuario también puede haber declarado el parámetro en la config
        // cuando /models solo devuelve ids. Nunca probamos con un turno de pago.
        const support =
          info?.effort ??
          (configured && info?.reasoning !== false
            ? { levels: [...REASONING_EFFORTS], explicit: false }
            : undefined);
        if (!support || !support.levels.length) {
          const why = support
            ? 'No hay niveles compatibles.'
            : info
              ? 'El proveedor no anuncia reasoning_effort.'
              : 'No se pudo verificar reasoning_effort en /models.';
          onClose(
            title +
              ' · ' +
              why +
              ' Nivel actual: ' +
              (current ?? configured ?? 'por defecto') +
              '.' +
              (current ? ' Usa /reasoning default para restaurarlo.' : ''),
          );
          return;
        }
        if (!argument) {
          setOptions(support);
          return;
        }
        const selected = support.levels.find((value) => value === argument);
        if (selected) apply(selected);
        else
          onClose(
            'Nivel no disponible para ' +
              title +
              '. Opciones: ' +
              support.levels.join(', ') +
              ', default.',
          );
      });
    return () => {
      active = false;
    };
  }, [config, argument]);
  if (!options)
    return <Text color={theme.textMuted}> Consultando niveles de razonamiento · Esc cancela</Text>;
  const values = ['default' as const, ...options.levels];
  return (
    <Box flexDirection="column" borderStyle="single" borderColor={theme.borderAccent} paddingX={1}>
      <Text color={theme.accent} bold>
        Razonamiento · {title}
      </Text>
      <Text color={theme.textMuted}>
        {options.explicit
          ? 'Niveles anunciados por el proveedor'
          : 'Niveles de Stratum · el proveedor no especifica cuáles admite'}{' '}
        · solo esta sesión
      </Text>
      <SelectList
        items={values.map((value) => ({
          value,
          label: value,
          hint: [
            value === 'default'
              ? configured
                ? 'configuración: ' + configured
                : 'decide el proveedor'
              : '',
            value === (current ?? 'default') ? 'actual' : '',
          ]
            .filter(Boolean)
            .join(' · '),
        }))}
        initialIndex={Math.max(0, values.indexOf(current ?? 'default'))}
        onSelect={(item) => apply(item.value)}
        onCancel={() => onClose()}
      />
    </Box>
  );
}
