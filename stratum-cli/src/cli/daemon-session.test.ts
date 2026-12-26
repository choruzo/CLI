import { describe, it, expect } from 'vitest';
import { daemonSettings } from './daemon-session.js';

describe('sesiones alojadas en el daemon', () => {
  it('solo envía ajustes del protocolo, sin copiar el entorno', () => {
    expect(
      daemonSettings({ readOnly: true, model: 'q', agent: 'dev', provider: 'local' }, 'code'),
    ).toEqual({
      cwd: process.cwd(),
      model: 'q',
      provider: 'local',
      agent: 'dev',
      sessionProfile: 'code',
      readOnly: true,
    });
    expect(daemonSettings({ resume: 's' })).toEqual({ resume: 's' });
  });
  it('no descarta opciones locales que cambiarían el significado de la petición', () => {
    for (const incompatible of [
      { plugins: false },
      { trustProjectPlugins: true },
      { plugin: ['my.mjs'] },
      { agent: 'companion' },
      { allowDestructive: true },
      { denyDestructive: true },
      { approvePlan: true },
      { resume: 's', model: 'other' },
      { outputFormat: 'stream-json' },
      { then: ['follow up'] },
      { fork: true },
      { delegate: 'general' },
    ])
      expect(() => daemonSettings(incompatible)).toThrow();
  });
});
