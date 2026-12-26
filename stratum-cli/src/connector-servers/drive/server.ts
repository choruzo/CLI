import { createMcpServer, serveStdio } from '../lib/mcp-stdio.js';
import { createDriveTools } from './tools.js';

serveStdio(
  createMcpServer(
    { name: 'drive', version: '1.0.0' },
    createDriveTools({
      fetch: globalThis.fetch,
      clientId: process.env.DRIVE_CLIENT_ID ?? '',
      clientSecret: process.env.DRIVE_CLIENT_SECRET ?? '',
      refreshToken: process.env.DRIVE_REFRESH_TOKEN ?? '',
      sources: process.env.DRIVE_SOURCES ?? '',
    }),
  ),
);
