/** Lecturas desde el propio destino SSH. No dependen de que Stratum o Node estén instalados allí. */
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { shellQuote as quote } from '../exec/backends/ssh.js';
import type { Probe } from './network.js';
import type { Data, Reader } from './observation.js';

const showIp = (ip: string) => (isIP(ip) === 6 ? '[' + ip + ']' : ip);
function ps(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

export async function remoteAddress(host: string, r: Reader): Promise<string[]> {
  const platform = await r.platform();
  const windows = platform === 'win32';
  const cmd = windows
    ? `[Net.Dns]::GetHostAddresses(${ps(host)}) | ForEach-Object { $_.IPAddressToString }`
    : platform === 'darwin'
      ? `dscacheutil -q host -a name ${quote(host)} | awk '/ip_address:/ {print $2}'`
      : `getent ahosts ${quote(host)}`;
  const out = await r.command(cmd, { windows, allowFailure: true });
  if (out.exitCode !== 0 && !(platform === 'linux' && out.exitCode === 2))
    throw new Error('Remote name resolver unavailable.');
  return [
    ...new Set(
      out.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/)[0]!)
        .filter((s) => isIP(s)),
    ),
  ];
}

export async function remoteDns(p: Probe, r: Reader): Promise<Data> {
  const record = p.record ?? 'A';
  const windows = (await r.platform()) === 'win32';
  const cmd = windows
    ? `$ErrorActionPreference='Stop'
      Resolve-DnsName -DnsOnly -Name ${ps(p.host!)} -Type ${record} ${p.server ? '-Server ' + ps(p.server) : ''} | ForEach-Object {
        @($_.IPAddress,$_.NameHost,$_.NameExchange,$_.Strings) | Where-Object { $_ }
      }`
    : `dig +tries=1 +time=${Math.ceil(p.timeoutMs / 1000)} +noall +answer +comments ${p.server ? '@' + quote(p.server) : ''} -q ${quote(p.host!)} -t ${record}`;
  const out = await r.command(cmd, { windows, allowFailure: true });
  if (!windows && out.exitCode === 127 && !p.server && (record === 'A' || record === 'AAAA')) {
    const answers = (await remoteAddress(p.host!, r)).filter(
      (ip) => isIP(ip) === (record === 'A' ? 4 : 6),
    );
    return {
      ok: answers.length > 0,
      answers,
      resolver: 'system',
      warning: 'dig unavailable. Includes hosts-file entries.',
    };
  }
  if (out.exitCode === 127) throw new Error('dig is required for this record on the remote host.');
  if (out.exitCode !== 0)
    throw new Error('Remote DNS query failed. Check resolver and permissions.');
  const status = /status: ([A-Z]+),/.exec(out.stdout)?.[1];
  const answers = out.stdout.split(/\r?\n/).filter((v) => v.trim() && !v.startsWith(';'));
  return {
    ok: answers.length > 0 && (!status || status === 'NOERROR'),
    status: status ?? null,
    answers: answers.slice(0, 40),
  };
}

export function parseRoute(text: string): Data {
  const hops = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)(?:\??:)?\s+(.+)$/.exec(line);
    if (!m) continue;
    const address = m[2]!.split(/\s+/).find((s) => isIP(s));
    const ms = [...m[2]!.matchAll(/(<?[\d.,]+)\s*ms/g)].map((t) => t[1]!.replace(',', '.'));
    hops.push({ hop: Number(m[1]), address: address ?? null, ms });
  }
  if (!hops.length)
    throw new Error('No usable route. Check traceroute/tracert availability and permissions.');
  return { hops: hops.slice(0, 12) };
}

export async function traceRoute(address: string, r: Reader): Promise<Data> {
  const platform = await r.platform();
  const windows = platform === 'win32';
  const cmd = windows
    ? `tracert.exe -d -h 12 -w 450 ${ps(address)}`
    : `${platform === 'darwin' && isIP(address) === 6 ? 'traceroute6' : 'traceroute'} -n -q 1 -w 1 -m 12 ${quote(address)}`;
  return parseRoute((await r.command(cmd, { windows, allowFailure: true })).stdout);
}

export function parseRemoteTls(text: string): Data {
  const certificates =
    text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (!certificates.length) throw new Error('No TLS certificate returned by openssl.');
  const chain = certificates.slice(0, 16).map((pem) => {
    const cert = new X509Certificate(pem);
    return {
      subject: cert.subject,
      issuer: cert.issuer,
      validFrom: cert.validFrom,
      validTo: cert.validTo,
      daysRemaining: Math.floor((Date.parse(cert.validTo) - Date.now()) / 86400000),
      san: cert.subjectAltName?.slice(0, 1200),
      fingerprint256: cert.fingerprint256,
    };
  });
  const result = /Verify return code:\s*(\d+)\s*\((.*)\)/.exec(text);
  const negotiated = /(?:New|Reused), ([^,]+), Cipher is (\S+)/.exec(text);
  return {
    ok: result?.[1] === '0',
    authorizationError: result?.[1] === '0' ? null : (result?.[2] ?? 'unverified'),
    chain,
    version: negotiated?.[1] ?? null,
    cipher: negotiated?.[2] ?? null,
  };
}

function windowsTls(host: string, ip: string, port: number): string {
  // Recoge los errores de validación para informar de ellos, sin enviar una petición.
  return `$ErrorActionPreference='Stop'
    $tcp=[Net.Sockets.TcpClient]::new()
    $tcp.Connect(${ps(ip)},${port})
    $ssl=[Net.Security.SslStream]::new($tcp.GetStream(),$false,{
      param($sender,$cert,$chain,$errors)
      $script:peer=@($chain.ChainElements | ForEach-Object {
        $x=$_.Certificate
        @{subject=$x.Subject;issuer=$x.Issuer;validFrom=$x.NotBefore.ToUniversalTime().ToString('o');validTo=$x.NotAfter.ToUniversalTime().ToString('o');daysRemaining=[math]::Floor(($x.NotAfter-(Get-Date)).TotalDays);san=($x.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.17' } | ForEach-Object { $_.Format($false) })}
      })
      $script:verification=[string]$errors
      return $true
    })
    try {
      $ssl.AuthenticateAsClient(${ps(host)})
      ConvertTo-Json -Compress -Depth 5 -InputObject @{ok=($script:verification -eq 'None');authorizationError=$script:verification;version=[string]$ssl.SslProtocol;cipher=[string]$ssl.CipherAlgorithm;chain=$script:peer}
    } finally { $ssl.Dispose();$tcp.Dispose() }`;
}

export async function serviceProbe(
  p: Probe,
  host: string,
  address: string,
  port: number,
  r: Reader,
): Promise<Data> {
  const windows = (await r.platform()) === 'win32';
  if (p.operation === 'tcp') {
    const cmd = windows
      ? `$client=[Net.Sockets.TcpClient]::new()
      $timer=[Diagnostics.Stopwatch]::StartNew()
      try { $client.Connect(${ps(address)},${port}); 'connected' }
      catch { $_.Exception.GetBaseException().SocketErrorCode.ToString() }
      finally { $timer.Stop(); $client.Dispose(); "elapsed=$($timer.ElapsedMilliseconds)" }`
      : `t0=$(date +%s%N)
         LC_ALL=C nc -z -v -w ${Math.ceil(p.timeoutMs / 1000)} ${quote(address)} ${port}
         rc=$?
         t1=$(date +%s%N)
         case "$t0$t1" in *[!0-9]*|'') ;; *) echo "elapsed=$(((t1-t0)/1000000))" ;; esac
         exit "$rc"`;
    const out = await r.command(cmd, { windows, allowFailure: true });
    const message = out.stderr + out.stdout;
    if (out.exitCode === 127) throw new Error('nc is required for remote TCP checks.');
    const duration = /^elapsed=(\d+)\s*$/m.exec(out.stdout);
    // El intervalo POSIX incluye el arranque de nc. BSD date puede carecer de nanos.
    const connectMs = duration ? Number(duration[1]) : null;
    if (out.exitCode === 0 && (!windows || /^connected\s*$/m.test(out.stdout)))
      return { ok: true, connectMs };
    const reason = /refused/i.test(message)
      ? 'refused'
      : /timed?\s*out/i.test(message)
        ? 'timeout'
        : /unreachable|no route/i.test(message)
          ? 'unreachable'
          : null;
    if (!reason) throw new Error('Remote TCP check unavailable. Check socket permissions and nc.');
    return { ok: false, reason, connectMs };
  }
  if (p.operation === 'tls') {
    if (windows)
      return JSON.parse((await r.command(windowsTls(host, address, port), { windows })).stdout);
    const verification = isIP(host)
      ? `-verify_ip ${quote(host)}`
      : `-servername ${quote(host)} -verify_hostname ${quote(host)}`;
    const out = await r.command(
      `openssl s_client -connect ${quote(showIp(address) + ':' + port)} ${verification} -showcerts </dev/null`,
    );
    return parseRemoteTls(out.stdout);
  }
  const q = windows ? ps : quote;
  const fmt =
    '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}';
  const pin = isIP(host) ? '' : `--resolve ${q(host + ':' + port + ':' + showIp(address))}`;
  const cmd = `${windows ? 'curl.exe' : 'curl'} -q -sS -g --noproxy '*' -I -o ${windows ? 'NUL' : '/dev/null'} --max-time ${p.timeoutMs / 1000} ${pin} -w ${q(fmt)} -- ${q(new URL(p.url!).href)}`;
  const out = await r.command(cmd, { windows, allowFailure: true });
  if (out.exitCode === 127) throw new Error('curl is required for remote HEAD requests.');
  const [status, dns, connect, tls, first, total] = out.stdout.trim().split(/\s+/).map(Number);
  if (!status) {
    if (out.exitCode === 28) return { ok: false, reason: 'timeout' };
    if (out.exitCode === 60) return { ok: false, reason: 'certificate_error' };
    if (out.exitCode === 7) return { ok: false, reason: 'connection_error' };
    throw new Error('Remote HTTP reader failed.');
  }
  // --resolve fija la IP. time_namelookup de curl ya no es la resolución DNS.
  return {
    ok: status >= 200 && status < 400,
    status,
    timings: {
      dnsMs: isIP(host) ? 0 : null,
      connectMs: (connect! - dns!) * 1000,
      tlsMs: tls ? (tls - connect!) * 1000 : null,
      ttfbMs: first! * 1000,
      totalMs: total! * 1000,
    },
  };
}
