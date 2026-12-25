/**
 * El lado servidor de un WebSocket, lo justo para el mundo de Home Assistant:
 * tramas de texto cortas y sin fragmentar, sobre loopback y con un solo cliente
 * conocido (el conector). No es un servidor WebSocket de uso general.
 */
import { createHash } from 'crypto';
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function textFrame(text: string): Buffer {
  const data = Buffer.from(text, 'utf8');
  const head =
    data.length < 126
      ? Buffer.from([0x81, data.length])
      : Buffer.from([0x81, 126, data.length >> 8, data.length & 0xff]);
  return Buffer.concat([head, data]);
}

/** Acepta la conexión y llama a `onMessage` con cada texto. Devuelve con qué contestar. */
export function acceptWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  onMessage: (text: string) => void,
): (value: unknown) => void {
  const key = String(req.headers['sec-websocket-key'] ?? '');
  const accept = createHash('sha1')
    .update(key + GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let pending = Buffer.alloc(0);
  socket.on('error', () => socket.destroy());
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.length < 2) return;
      const opcode = pending[0]! & 0x0f;
      let length = pending[1]! & 0x7f;
      let at = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        at = 4;
      }
      // Lo que manda un cliente va siempre enmascarado (4 bytes de máscara).
      if (pending.length < at + 4 + length) return;
      const mask = pending.subarray(at, at + 4);
      const data = Buffer.from(pending.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < data.length; i++) data[i]! ^= mask[i % 4]!;
      pending = pending.subarray(at + 4 + length);
      if (opcode === 0x8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      if (opcode === 0x1) onMessage(data.toString('utf8'));
    }
  });
  return (value) => void socket.write(textFrame(JSON.stringify(value)));
}
