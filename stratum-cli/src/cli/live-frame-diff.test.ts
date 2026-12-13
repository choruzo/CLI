import { describe, expect, it } from 'vitest';
import { LiveFrameDiff } from './live-frame-diff.js';

const erase = (n: number) => '\x1b[2K\x1b[1A'.repeat(n) + '\x1b[2K\x1b[G';

describe('LiveFrameDiff', () => {
  it('updates only changed lines and returns to the trailing cursor row', () => {
    const diff = new LiveFrameDiff();
    const first = erase(4) + 'first\nsame\nlong line\nfooter\n';
    expect(diff.update(first)).toBe(first);
    const second = erase(4) + 'new\nsame\nx\nfooter\n';
    expect(diff.update(second)).toBe('\r\x1b[4A\x1b[2Knew\r\x1b[2B\x1b[2Kx\r\x1b[2B');
    expect(diff.update(second)).toBe('');
    expect(diff.update(erase(4) + 'new\nsame\nx\n\n')).toBe('\r\x1b[1A\x1b[2K\r\x1b[1B');
  });

  it('passes through geometry changes, static commits and unknown writes', () => {
    const diff = new LiveFrameDiff();
    const frame = erase(2) + 'one\ntwo\n';
    expect(diff.update(frame, 80, 14)).toBe(frame);
    expect(diff.update(frame, 60, 14)).toBe(frame);
    expect(diff.update(frame, 60, 24)).toBe(frame);
    const taller = erase(2) + 'one\ntwo\nthree\n';
    expect(diff.update(taller, 60, 24)).toBe(taller);
    for (const chunk of [erase(3), 'history\n', '\x1b[?1049h', '\x1b[2J']) {
      expect(diff.update(chunk)).toBe(chunk);
      expect(diff.update(frame)).toBe(frame);
    }
  });
});
