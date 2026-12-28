import { Resolver, lookup } from 'node:dns/promises';
import { isIP, createConnection } from 'node:net';
import { connect, type DetailedPeerCertificate } from 'node:tls';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { z } from 'zod';
import { addressScope, isAllowedHost } from '../web/safe-fetch.js';
import { observation, targetField, type Reader, type Data } from './observation.js';
import { remoteDns, remoteAddress, serviceProbe, traceRoute } from './network-host.js';

function validHost(value: string): boolean {
  return (
    !!isIP(value) ||
    (!/^[\d.]+$/.test(value) &&
      value
        .replace(/\.$/, '')
        .split('.')
        .every((p) => /^[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?$/.test(p)))
  );
}
const probeSchema = z
  .object({
    target: targetField,
    operation: z.enum(['dns', 'tcp', 'tls', 'http', 'trace']),
    host: z
      .string()
      .min(1)
      .max(253)
      .refine(validHost, 'Expected a single hostname or IP address.')
      .optional(),
    port: z.number().int().min(1).max(65535).optional(),
    url: z
      .string()
      .max(1500)
      .url()
      .refine((value) => {
        try {
          const u = new URL(value);
          return (
            ['http:', 'https:'].includes(u.protocol) &&
            !u.username &&
            !u.password &&
            !u.search &&
            !u.hash &&
            !/[\p{Cc}\\]/u.test(value) &&
            validHost(u.hostname.replace(/^\[|\]$/g, '')) &&
            u.port !== '0'
          );
        } catch {
          return false;
        }
      }, 'Use a plain HTTP(S) URL without credentials, query parameters or fragment.')
      .optional(),
    record: z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS']).optional(),
    server: z
      .string()
      .refine((s) => !!isIP(s) && addressScope(s) !== 'forbidden', 'DNS server IP required.')
      .optional(),
    timeoutMs: z.number().int().min(100).max(15000).default(5000),
  })
  .strict()
  .superRefine((p, ctx) => {
    const error = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (p.operation === 'http' ? !p.url || p.host : !p.host || p.url)
      error('Pass only url for http, only host for the other operations.');
    if (p.port && p.operation !== 'tcp' && p.operation !== 'tls')
      error('Only tcp and tls accept port.');
    if (p.operation === 'tcp' && !p.port) error('tcp requires one port.');
    if (p.operation !== 'dns' && (p.server || p.record))
      error('Only dns accepts server and record.');
  });
export type Probe = z.infer<typeof probeSchema>;

export function failure(code: string): Data {
  const reason =
    (
      {
        ECONNREFUSED: 'refused',
        ETIMEDOUT: 'timeout',
        ETIMEOUT: 'timeout',
        EHOSTUNREACH: 'unreachable',
        ENETUNREACH: 'unreachable',
        ENOTFOUND: 'not_found',
        ENODATA: 'no_data',
        ESERVFAIL: 'server_failure',
        ECONNRESET: 'reset',
        EAI_AGAIN: 'temporary_dns_failure',
      } as Record<string, string>
    )[code] ?? 'connection_error';
  return { ok: false, reason, code };
}

async function dnsProbe(p: Probe, signal: AbortSignal): Promise<Data> {
  const resolver = new Resolver({ timeout: p.timeoutMs, tries: 1 });
  if (p.server) resolver.setServers([p.server]);
  const cancel = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const records = await resolver.resolve(p.host!, p.record ?? 'A');
    const answers = Array.isArray(records) ? records : [records];
    return { ok: true, answers: answers.slice(0, 40), omitted: Math.max(0, answers.length - 40) };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

const ms = (start: number) => Math.round((performance.now() - start) * 10) / 10;
const unbracket = (s: string) => s.replace(/^\[|\]$/g, '');

function tcp(address: string, port: number, signal: AbortSignal): Promise<Data> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const socket = createConnection({ host: address, port, signal });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.destroy();
      resolve({ ok: true, connectMs: ms(start) });
    });
  });
}

function tls(host: string, address: string, port: number, signal: AbortSignal): Promise<Data> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    // Se inspecciona el fallo de confianza. No se envían datos de aplicación.
    const socket = connect({
      host: address,
      port,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false,
    });
    const abort = () => socket.destroy(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    socket.once('close', () => signal.removeEventListener('abort', abort));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      try {
        const chain: Data[] = [];
        const seen = new Set<string>();
        let cert: DetailedPeerCertificate | undefined = socket.getPeerCertificate(true);
        while (cert?.fingerprint256 && chain.length < 16 && !seen.has(cert.fingerprint256)) {
          seen.add(cert.fingerprint256);
          chain.push({
            subject: cert.subject.CN,
            issuer: cert.issuer.CN,
            validFrom: cert.valid_from,
            validTo: cert.valid_to,
            daysRemaining: Math.floor((Date.parse(cert.valid_to) - Date.now()) / 86400000),
            san: cert.subjectaltname?.slice(0, 1200),
            fingerprint256: cert.fingerprint256,
          });
          cert = cert.issuerCertificate;
        }
        resolve({
          ok: socket.authorized,
          authorizationError: socket.authorized ? null : String(socket.authorizationError),
          tlsMs: ms(start),
          version: socket.getProtocol(),
          cipher: socket.getCipher()?.name,
          chain,
        });
      } catch (e) {
        reject(e);
      } finally {
        socket.destroy();
      }
    });
  });
}

function head(
  url: URL,
  address: string,
  port: number,
  signal: AbortSignal,
  start: number,
  dnsMs: number,
): Promise<Data> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const host = unbracket(url.hostname);
    const send = secure ? https : http;
    let connected: number | null = null,
      ready: number | null = null;
    const req = send(
      {
        host: address,
        port,
        method: 'HEAD',
        path: url.pathname,
        signal,
        ...(secure ? { servername: isIP(host) ? '' : host, rejectUnauthorized: true } : {}),
        agent: false,
        headers: { Host: url.host, Connection: 'close' },
      },
      (res) => {
        const ttfbMs = ms(start);
        const status = res.statusCode ?? 0;
        res.on('error', reject);
        res.on('end', () =>
          resolve({
            ok: status >= 200 && status < 400,
            status,
            timings: {
              dnsMs,
              connectMs: connected === null ? null : Math.max(0, connected - dnsMs),
              tlsMs:
                secure && connected !== null && ready !== null
                  ? Math.max(0, ready - connected)
                  : null,
              ttfbMs,
              totalMs: ms(start),
            },
          }),
        );
        res.resume();
      },
    );
    req.once('socket', (socket) => {
      socket.once('connect', () => {
        connected = ms(start);
      });
      socket.once('secureConnect', () => {
        ready = ms(start);
      });
    });
    req.once('error', reject);
    req.end();
  });
}

async function read(p: Probe, reader: Reader, start: number): Promise<Data> {
  if (p.operation === 'dns') {
    const result = reader.local ? await dnsProbe(p, reader.signal) : await remoteDns(p, reader);
    return { record: p.record ?? 'A', ...result };
  }
  const url = p.url ? new URL(p.url) : undefined;
  const host = url ? unbracket(url.hostname) : p.host!;
  const port = p.port ?? (url?.port ? Number(url.port) : url?.protocol === 'http:' ? 80 : 443);
  const addresses = isIP(host)
    ? [host]
    : reader.local
      ? (await lookup(host, { all: true })).map((row) => row.address)
      : await remoteAddress(host, reader);
  const dnsMs = isIP(host) ? 0 : ms(start);
  reader.signal.throwIfAborted();
  if (!addresses.length) return failure('ENOTFOUND');
  // Se conecta a la misma IP que se acaba de validar. La cabecera Host y SNI conservan el nombre.
  for (const ip of addresses) {
    const scope = addressScope(ip);
    if (scope === 'forbidden') throw new Error('Reserved, metadata or link-local address refused.');
    if (url && scope === 'local' && !isAllowedHost(url, reader.config.tools.webFetch.allowHosts)) {
      throw new Error('Private HTTP destination requires tools.webFetch.allowHosts.');
    }
  }
  const address = addresses[0]!;
  if (p.operation === 'trace') return { address, ...(await traceRoute(address, reader)) };
  const result = !reader.local
    ? await serviceProbe(p, host, address, port, reader)
    : url
      ? await head(url, address, port, reader.signal, start, dnsMs)
      : p.operation === 'tls'
        ? await tls(host, address, port, reader.signal)
        : await tcp(address, port, reader.signal);
  return {
    address,
    port,
    ...(!reader.local && !isIP(host) ? { resolverRoundTripMs: dnsMs } : {}),
    ...result,
  };
}

async function probe(p: Probe, reader: Reader): Promise<Data> {
  const start = performance.now();
  const timer = AbortSignal.timeout(p.timeoutMs);
  const signal = AbortSignal.any([reader.signal, timer]);
  const base = { operation: p.operation, destination: p.url ?? p.host };
  const bounded: Reader = {
    ...reader,
    signal,
    platform: () => reader.platform(signal),
    command: (command, opts) => reader.command(command, { ...opts, signal }),
  };
  let abort: (() => void) | undefined;
  try {
    const result = await Promise.race([
      read(p, bounded, start),
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
    return { ...base, ...result, elapsedMs: ms(start) };
  } catch (e) {
    reader.signal.throwIfAborted();
    // El reloj del cliente incluye la conexión SSH, TOFU y el arranque del
    // lector. Solo el proceso remoto puede atribuir un timeout al servicio.
    if (!reader.local) {
      if (timer.aborted)
        throw new Error('Remote observation timed out. The destination service was not verified.');
      throw e;
    }
    const code = timer.aborted ? 'ETIMEDOUT' : (e as NodeJS.ErrnoException).code;
    if (
      !code ||
      !/^(?:E[A-Z_]+|ERR_TLS_.*|CERT_.*|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_.*)$/.test(code)
    )
      throw e;
    return { ...base, ...failure(code), elapsedMs: ms(start) };
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

export const netProbeTool = observation(
  'net_probe',
  'Check one service from target. dns: host and optional record/server. tcp: host and port. tls: host and optional port (443), certificate chain. http: HEAD url, no redirects or body. trace: route to host.',
  probeSchema,
  probe,
);
