#!/usr/bin/env node
/**
 * WebTransport probe: checks whether a browser (an iPhone, iPad or Mac Safari in particular) can open a WebTransport
 * session to this package's HTTP/3 server, and says in plain words where it stops when it cannot. It checks two-way
 * and one-way streams the browser opens, datagrams, a stream the server opens, and a reply on that stream.
 *
 * Build the native binding first (see probe/README.md), then from the repository root:
 *
 *   npm run probe
 *
 * Node 24 or later runs this file directly (type stripping).
 *
 * What runs:
 * - an HTTP/3 WebTransport server on UDP: `@fails-components/webtransport` from this repository, which loads the
 *   local `transports/http3-quiche` build, with a fresh 7-day P-256 certificate that clients pin through
 *   `serverCertificateHashes`, path `/wt`. This is how the Genesys game server sets it up. It echoes every
 *   bidirectional stream and datagram and logs each step of every session.
 * - the phone page on TCP (`--http-port`, all interfaces). WebTransport needs a secure context and a phone cannot
 *   open `localhost`, so a Cloudflare quick tunnel (`cloudflared`) serves this page at a public
 *   `https://….trycloudflare.com` address. `--no-tunnel` turns that off. Only the page goes through Cloudflare: the
 *   WebTransport connect goes straight to this machine's LAN address over UDP, so the phone must be on the same Wi-Fi.
 * - the dashboard on `127.0.0.1` only (`--dashboard-port`, never tunnelled): the QR code, the firewall check, and the
 *   server log and phone results as they arrive.
 *
 * Options: `--host <lan-ip>`, `--wt-port 4433`, `--http-port 8787`, `--dashboard-port 8788`, `--no-tunnel`,
 * `--tunnel-protocol http2|quic`, `--no-open` (do not open the dashboard in the default browser).
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { Http3Server, quicheLoaded } from '@fails-components/webtransport';

import { createEphemeralWebTransportCertificate } from './certificate.ts';

import type { WebTransport as ServerSession } from '@fails-components/webtransport';

const DEFAULT_WEBTRANSPORT_PATH = '/wt';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PHONE_PAGE = join(SCRIPT_DIR, 'probe.html');
const DASHBOARD_PAGE = join(SCRIPT_DIR, 'dashboard.html');
/** Largest report body the phone page may post. */
const MAX_REPORT_BYTES = 256 * 1024;
/** Events kept in memory for the dashboard and the phone page. */
const KEPT_EVENTS = 500;

const USAGE = `Usage: npm run probe -- [options]
  --host <ip>                LAN address the phone connects to (default: the first private IPv4 of this machine)
  --wt-port <port>           UDP port of the WebTransport server (default 4433)
  --http-port <port>         TCP port of the phone page (default 8787)
  --dashboard-port <port>    TCP port of the dashboard, on 127.0.0.1 only (default 8788)
  --no-tunnel                do not serve the phone page through a Cloudflare quick tunnel
  --tunnel-protocol <proto>  how cloudflared reaches Cloudflare: http2 (TCP 443) or quic (default http2)
  --no-open                  do not open the dashboard in the default browser`;

const { values: args } = parseArgs({
  options: {
    host: { type: 'string' },
    'wt-port': { type: 'string', default: '4433' },
    'http-port': { type: 'string', default: '8787' },
    'dashboard-port': { type: 'string', default: '8788' },
    'no-tunnel': { type: 'boolean', default: false },
    'tunnel-protocol': { type: 'string', default: 'http2' },
    'no-open': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const options = {
  host: args.host,
  wtPort: args['wt-port'],
  httpPort: args['http-port'],
  dashboardPort: args['dashboard-port'],
  tunnel: !args['no-tunnel'],
  tunnelProtocol: args['tunnel-protocol'],
  open: !args['no-open'],
};
const wtPort = Number(options.wtPort);
const httpPort = Number(options.httpPort);
const dashboardPort = Number(options.dashboardPort);
const lanHost = options.host ?? firstPrivateIpv4();

if (!lanHost) {
  console.error('No private IPv4 address found. Pass the LAN address with --host.');
  process.exit(1);
}

/** The first IPv4 address in 10/8, 172.16/12 or 192.168/16, which is what a phone on the same Wi-Fi can reach. */
function firstPrivateIpv4(): string | undefined {
  const candidates: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        candidates.push(entry.address);
      }
    }
  }
  const isPrivate = (address: string): boolean => {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b !== undefined && b >= 16 && b <= 31);
  };
  return candidates.find(isPrivate) ?? candidates[0];
}

// ---------------------------------------------------------------------------------------------------------------
// Event log, shared by the console, the dashboard and the phone page
// ---------------------------------------------------------------------------------------------------------------

/** Steps of one WebTransport session, as this server saw them. The phone page reads these to explain its result. */
type SessionPhase =
  | 'connect' | 'ready' | 'ready-failed' | 'stream' | 'datagram' | 'uni-stream' | 'server-stream'
  | 'server-stream-reply' | 'closed';

/** How long the server waits to open its own stream before it logs that the browser gives it no stream credit. */
const SERVER_STREAM_WAIT_MS = 5000;

interface ProbeEvent {
  seq: number;
  time: string;
  kind: 'info' | 'session' | 'report';
  text: string;
  session?: number;
  phase?: SessionPhase;
  verdict?: string;
}

const events: ProbeEvent[] = [];
let nextSeq = 1;

function record(event: Omit<ProbeEvent, 'seq' | 'time'>): void {
  const entry: ProbeEvent = { seq: nextSeq++, time: new Date().toISOString(), ...event };
  events.push(entry);
  if (events.length > KEPT_EVENTS) {
    events.shift();
  }
  console.log(`${entry.time.slice(11, 23)} ${entry.text}`);
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return typeof error === 'object' ? JSON.stringify(error) : String(error);
}

// ---------------------------------------------------------------------------------------------------------------
// WebTransport server
// ---------------------------------------------------------------------------------------------------------------

const certificate = await createEphemeralWebTransportCertificate();
const hashBase64 = Buffer.from(certificate.serverCertificateHashes[0]!.value).toString('base64');
const wtUrl = `https://${lanHost}:${wtPort}${DEFAULT_WEBTRANSPORT_PATH}`;

await quicheLoaded;
// Same constructor arguments as the Genesys game server (WebTransportNetworkServer.listen).
const http3 = new Http3Server({
  port: wtPort,
  host: '0.0.0.0',
  secret: randomBytes(32).toString('hex'),
  cert: certificate.cert,
  privKey: certificate.privKey,
});

let nextSessionId = 1;

async function acceptSessions(): Promise<void> {
  const reader = http3.sessionStream(DEFAULT_WEBTRANSPORT_PATH).getReader();
  for (;;) {
    const { done, value: session } = await reader.read();
    if (done || !session) {
      return;
    }
    void handleSession(session, nextSessionId++);
  }
}

async function handleSession(session: ServerSession, id: number): Promise<void> {
  const tag = `[session ${id}]`;
  const t0 = Date.now();
  record({ kind: 'session', session: id, phase: 'connect', text: `${tag} CONNECT received` });
  try {
    await session.ready;
  } catch (error) {
    record({
      kind: 'session', session: id, phase: 'ready-failed',
      text: `${tag} ready FAILED after ${Date.now() - t0} ms: ${describe(error)}`,
    });
    return;
  }
  record({ kind: 'session', session: id, phase: 'ready', text: `${tag} ready after ${Date.now() - t0} ms` });
  session.closed.then(
    (info) => record({
      kind: 'session', session: id, phase: 'closed',
      text: `${tag} closed after ${Date.now() - t0} ms: ${JSON.stringify(info ?? {})}`,
    }),
    (error: unknown) => record({
      kind: 'session', session: id, phase: 'closed',
      text: `${tag} closed with an error after ${Date.now() - t0} ms: ${describe(error)}`,
    }),
  );
  void echoStreams(session, id);
  void echoDatagrams(session, id);
  void readUnidirectionalStreams(session, id);
  void openServerStream(session, id);
}

/** Logs what arrives on each stream the browser opens one way. The page reads the log to see whether it got here. */
async function readUnidirectionalStreams(session: ServerSession, id: number): Promise<void> {
  const incoming = (session as unknown as { incomingUnidirectionalStreams?: ReadableStream<ReadableStream<Uint8Array>> })
    .incomingUnidirectionalStreams;
  if (!incoming) {
    return;
  }
  try {
    const streams = incoming.getReader();
    for (let index = 1; ; index++) {
      const { done, value: stream } = await streams.read();
      if (done || !stream) {
        return;
      }
      const reader = stream.getReader();
      let text = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        text += new TextDecoder().decode(chunk.value);
      }
      record({
        kind: 'session', session: id, phase: 'uni-stream',
        text: `[session ${id}] one-way stream ${index} from the browser: "${text}"`,
      });
    }
  } catch (error) {
    record({ kind: 'session', session: id, text: `[session ${id}] one-way streams ended: ${describe(error)}` });
  }
}

/** Opens a stream from the server side and sends "hello", which the page waits for. */
async function openServerStream(session: ServerSession, id: number): Promise<void> {
  const tag = `[session ${id}]`;
  const t0 = Date.now();
  const slow = setTimeout(() => record({
    kind: 'session', session: id,
    text: `${tag} still waiting to open a stream to the browser after ${SERVER_STREAM_WAIT_MS} ms`,
  }), SERVER_STREAM_WAIT_MS);
  try {
    const stream = await session.createBidirectionalStream();
    clearTimeout(slow);
    const writer = stream.writable.getWriter();
    await writer.write(new TextEncoder().encode('hello'));
    await writer.close();
    record({
      kind: 'session', session: id, phase: 'server-stream',
      text: `${tag} opened a stream to the browser and sent "hello" after ${Date.now() - t0} ms`,
    });
    // The browser answers on the same stream. If it can, the game's stream could be opened by the server instead,
    // which needs no stream credit from the server.
    const reader = stream.readable.getReader();
    let reply = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      reply += new TextDecoder().decode(chunk.value);
    }
    record({
      kind: 'session', session: id, phase: 'server-stream-reply',
      text: `${tag} the browser replied on the server's stream: "${reply}"`,
    });
  } catch (error) {
    clearTimeout(slow);
    record({ kind: 'session', session: id, text: `${tag} the server's stream to the browser failed: ${describe(error)}` });
  }
}

async function echoStreams(session: ServerSession, id: number): Promise<void> {
  try {
    const reader = session.incomingBidirectionalStreams.getReader();
    for (let index = 1; ; index++) {
      const { done, value: stream } = await reader.read();
      if (done || !stream) {
        return;
      }
      void echoStream(stream, id, index);
    }
  } catch (error) {
    record({ kind: 'session', session: id, text: `[session ${id}] incoming streams ended: ${describe(error)}` });
  }
}

async function echoStream(
  stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
  id: number,
  index: number,
): Promise<void> {
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      await writer.write(value);
    }
    await writer.close();
    record({ kind: 'session', session: id, phase: 'stream', text: `[session ${id}] stream ${index} echoed ${bytes} bytes` });
  } catch (error) {
    record({
      kind: 'session', session: id,
      text: `[session ${id}] stream ${index} failed after ${bytes} bytes: ${describe(error)}`,
    });
  }
}

async function echoDatagrams(session: ServerSession, id: number): Promise<void> {
  const datagrams = session.datagrams;
  if (!datagrams) {
    record({ kind: 'session', session: id, text: `[session ${id}] no datagram support on this session` });
    return;
  }
  try {
    const writable = typeof datagrams.createWritable === 'function' ? datagrams.createWritable() : datagrams.writable;
    const writer = writable.getWriter();
    const reader = datagrams.readable.getReader();
    for (let count = 1; ; count++) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      if (count <= 3) {
        record({
          kind: 'session', session: id, phase: 'datagram',
          text: `[session ${id}] datagram ${count} (${value.byteLength} bytes) echoed`,
        });
      }
      await writer.write(value);
    }
  } catch (error) {
    record({ kind: 'session', session: id, text: `[session ${id}] datagrams ended: ${describe(error)}` });
  }
}

void acceptSessions().catch((error: unknown) => record({ kind: 'info', text: `session stream ended: ${describe(error)}` }));
http3.startServer();
await http3.ready;

// ---------------------------------------------------------------------------------------------------------------
// Firewall (Windows): a phone's UDP packets are dropped unless a rule lets the port in
// ---------------------------------------------------------------------------------------------------------------

const FIREWALL_RULE = `Genesys WebTransport probe (UDP ${wtPort})`;
const firewallAddCommand = `New-NetFirewallRule -DisplayName '${FIREWALL_RULE}' -Direction Inbound -Protocol UDP `
  + `-LocalPort ${wtPort} -Action Allow -Profile Private`;
const firewallRemoveCommand = `Remove-NetFirewallRule -DisplayName '${FIREWALL_RULE}'`;

type FirewallStatus = 'not-windows' | 'checking' | 'open' | 'missing' | 'unknown';
let firewall: FirewallStatus = process.platform === 'win32' ? 'checking' : 'not-windows';

function powershell(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
  });
}

async function checkFirewall(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  try {
    const found = await powershell(
      `(Get-NetFirewallRule -DisplayName '${FIREWALL_RULE}' -ErrorAction SilentlyContinue | `
        + 'Where-Object { $_.Enabled -eq \'True\' } | Measure-Object).Count',
    );
    const next: FirewallStatus = Number(found) > 0 ? 'open' : 'missing';
    if (next !== firewall) {
      firewall = next;
      record({
        kind: 'info',
        text: next === 'open'
          ? `Firewall: the rule "${FIREWALL_RULE}" lets the phone in.`
          : `Firewall: no rule for UDP ${wtPort}. Use "Open the firewall" on the dashboard, or in an admin PowerShell: `
            + firewallAddCommand,
      });
    }
  } catch (error) {
    firewall = 'unknown';
    record({ kind: 'info', text: `Firewall check failed: ${describe(error)}` });
  }
}

/** Asks Windows to add the rule. Windows shows its own admin prompt; nothing changes unless the user accepts it. */
function requestFirewallRule(): void {
  const inner = firewallAddCommand.replace(/'/g, '\'\'');
  void powershell(
    'Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait '
      + `-ArgumentList '-NoProfile','-Command','${inner}'`,
  ).then(
    () => checkFirewall(),
    (error: unknown) => record({ kind: 'info', text: `The firewall rule was not added: ${describe(error)}` }),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Phone page (tunnelled) and dashboard (127.0.0.1 only)
// ---------------------------------------------------------------------------------------------------------------

let phoneUrl: string | null = null;
let tunnelState: 'off' | 'starting' | 'up' | 'failed' = options.tunnel ? 'starting' : 'off';

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REPORT_BYTES) {
        reject(new Error('report too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Session steps after `since`, for the phone page to compare with what the browser saw. */
function sessionEventsSince(since: number): ProbeEvent[] {
  return events.filter((event) => event.seq > since && event.kind === 'session');
}

function recordReport(report: Record<string, unknown>): void {
  const env = (report.environment ?? {}) as Record<string, unknown>;
  const verdict = String(report.verdict ?? 'no verdict');
  const lines = [`Phone result: ${verdict}`, `  ${String(env.userAgent ?? 'unknown browser')}`];
  for (const test of (report.tests ?? []) as Array<Record<string, unknown>>) {
    lines.push(`  ${String(test.name)}: ${String(test.outcome)}${test.detail ? ` (${String(test.detail)})` : ''}`);
  }
  record({ kind: 'report', verdict, text: lines.join('\n') });
}

const phoneServer = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://probe');
  if (req.method === 'GET' && url.pathname === '/') {
    // Read on every request so the page can be edited while the server runs.
    const config = { url: wtUrl, hash: hashBase64, wtPort };
    send(res, 200, 'text/html; charset=utf-8', readFileSync(PHONE_PAGE, 'utf8').replace('__PROBE_CONFIG__', JSON.stringify(config)));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    const since = Number(url.searchParams.get('since') ?? 0);
    send(res, 200, 'application/json', JSON.stringify({ last: nextSeq - 1, firewall, events: sessionEventsSince(since) }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/report') {
    readBody(req).then((body) => {
      recordReport(JSON.parse(body) as Record<string, unknown>);
      send(res, 204, 'text/plain', '');
    }).catch((error: unknown) => send(res, 400, 'text/plain', describe(error)));
    return;
  }
  send(res, 404, 'text/plain', 'not found');
});

const dashboardServer = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://dashboard');
  if (req.method === 'GET' && url.pathname === '/') {
    send(res, 200, 'text/html; charset=utf-8', readFileSync(DASHBOARD_PAGE, 'utf8'));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/state') {
    send(res, 200, 'application/json', JSON.stringify({
      phoneUrl,
      tunnel: tunnelState,
      lanPageUrl: `http://${lanHost}:${httpPort}/`,
      localPageUrl: `http://localhost:${httpPort}/`,
      wtUrl,
      wtPort,
      firewall,
      firewallAddCommand,
      firewallRemoveCommand,
      events,
    }));
    return;
  }
  // Only the dashboard's own fetch: it sends a custom header, which another site's page cannot send to this origin
  // without a CORS preflight this server never answers. The server also listens on 127.0.0.1 only.
  if (req.method === 'POST' && url.pathname === '/firewall' && process.platform === 'win32'
    && req.headers['x-probe-dashboard'] === '1') {
    requestFirewallRule();
    send(res, 202, 'text/plain', 'asked Windows for the rule');
    return;
  }
  send(res, 404, 'text/plain', 'not found');
});

await new Promise<void>((resolve) => phoneServer.listen(httpPort, '0.0.0.0', resolve));
await new Promise<void>((resolve) => dashboardServer.listen(dashboardPort, '127.0.0.1', resolve));

const dashboardUrl = `http://localhost:${dashboardPort}/`;
record({ kind: 'info', text: `WebTransport server: ${wtUrl} (UDP ${wtPort})` });
record({ kind: 'info', text: `Dashboard: ${dashboardUrl}` });
void checkFirewall();

// ---------------------------------------------------------------------------------------------------------------
// Cloudflare quick tunnel and the browser
// ---------------------------------------------------------------------------------------------------------------

let tunnel: ChildProcess | null = null;
if (options.tunnel) {
  // HTTP/2 over TCP 443: cloudflared's default (QUIC on UDP 7844) is blocked on many networks, and a tunnel that
  // cannot connect still prints its address, which then answers "Cloudflare Tunnel error".
  tunnel = spawn('cloudflared', [
    'tunnel', '--no-autoupdate', '--protocol', options.tunnelProtocol, '--url', `http://localhost:${httpPort}`,
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let assignedUrl: string | null = null;
  let errorLines = 0;
  const scan = (chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(line);
      if (match && !assignedUrl) {
        assignedUrl = `${match[0]}/`;
        record({ kind: 'info', text: `Tunnel address assigned: ${assignedUrl}. Waiting for cloudflared to connect…` });
      }
      // The address only works once a connection to Cloudflare is registered.
      if (/Registered tunnel connection/.test(line) && assignedUrl && !phoneUrl) {
        phoneUrl = assignedUrl;
        tunnelState = 'up';
        record({ kind: 'info', text: `Tunnel connected. Phone page: ${phoneUrl}` });
      }
      if (/\bERR\b/.test(line) && errorLines < 10) {
        errorLines++;
        record({ kind: 'info', text: `cloudflared: ${line.replace(/^\S+\s+ERR\s+/, '').trim()}` });
      }
    }
  };
  tunnel.stdout?.on('data', scan);
  tunnel.stderr?.on('data', scan);
  tunnel.on('error', (error) => {
    tunnelState = 'failed';
    record({ kind: 'info', text: `cloudflared did not start: ${describe(error)}. Install cloudflared, or run with --no-tunnel.` });
  });
  tunnel.on('exit', (code) => {
    if (tunnelState !== 'failed') {
      tunnelState = 'failed';
      record({ kind: 'info', text: `cloudflared exited with code ${String(code)}` });
    }
  });
} else {
  record({ kind: 'info', text: 'No tunnel: a phone needs an https page, so only browsers on this machine can run the probe.' });
}

if (options.open) {
  const [command, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', dashboardUrl]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [dashboardUrl]];
  spawn(command as string, args as string[], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
}

const shutdown = (): void => {
  tunnel?.kill();
  phoneServer.close();
  dashboardServer.close();
  try {
    http3.stopServer();
  } catch {
    // Already stopped.
  }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
