import { execa } from 'execa';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'stratum-cli-bench-'));
const cases = [
  '--version',
  '--help',
  'config list --global --json',
  'daemon status --json',
  'ps --help',
  'run --help',
  'chat --help',
];
const entries = process.argv.slice(2).map((p) => resolve(p));
if (!entries.length) entries.push(resolve('dist/index.js'));
try {
  for (const command of cases) {
    const ms = entries.map(() => []);
    for (let i = 0; i < 6; i++) {
      let expected;
      for (let j = 0; j < entries.length; j++) {
        const index = (j + i) % entries.length;
        const start = performance.now();
        const { stdout, stderr, exitCode } = await execa(
          process.execPath,
          [entries[index], ...command.split(' ')],
          {
            cwd: home,
            env: { HOME: home, USERPROFILE: home, NO_COLOR: '1' },
            reject: false,
            timeout: 30000,
          },
        );
        if (i) ms[index].push(Math.round(performance.now() - start));
        assert.equal(exitCode, command === 'daemon status --json' ? 1 : 0, stderr);
        if (expected) assert.deepEqual({ stdout, stderr }, expected);
        expected = { stdout, stderr };
      }
    }
    console.log(JSON.stringify({ command, ms }));
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
