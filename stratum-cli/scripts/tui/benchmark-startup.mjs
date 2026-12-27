import { resolve } from 'node:path';
import { launch } from './harness.mjs';
import { mockConfig, startMockLlm } from './mock-llm.mjs';

const entries = process.argv.slice(2).map((path) => resolve(path));
if (!entries.length) entries.push(resolve('dist/index.js'));
const ms = entries.map(() => []);
const mock = await startMockLlm();
try {
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < entries.length; j++) {
      const index = (i + j) % entries.length;
      const start = performance.now();
      const terminal = launch({ entry: entries[index], config: mockConfig(mock.baseUrl) });
      try {
        await terminal.waitForBanner(30000);
        if (i) ms[index].push(Math.round(performance.now() - start));
      } finally {
        await terminal.close();
      }
    }
  }
  console.log(JSON.stringify({ command: 'chat (prompt)', ms }));
} finally {
  await mock.close();
}
