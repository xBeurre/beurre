import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { timingSafeEqual, randomBytes, createHash } from 'node:crypto';
import { format as utilFormat } from 'node:util';
import forge from 'node-forge';
import qrcodeTerminal from 'qrcode-terminal';
import { Terminal } from '@oh-my-pi/pi-utils/vterm';
import type { BufferLine } from '@oh-my-pi/pi-utils/vterm/buffer';
import type { Server, ServerWebSocket } from 'bun';
import { getBeurreDir } from './config.ts';
import { PALETTE_RGB } from './theme.ts';
import {
  pwaDashboardHtml,
  PWA_MANIFEST,
  SERVICE_WORKER_JS,
  PWA_ICON_SVG,
  generatePngIcon,
} from './remote-pwa.ts';

export interface RemoteMeta {
  model?: string;
  cwd?: string;
  sessionId?: string;
}

export interface RemoteHostHandle {
  url: string;
  dashboardUrl: string;
  fingerprint: string;
  port: number;
  /** (Re)print the pairing QR + full URL to the real terminal. */
  showPairing(): void;
  stop(): void;
  setBusy(busy: boolean): void;
  setMeta(meta: Partial<RemoteMeta>): void;
}

interface ClientData {
  bad: boolean;
  hello: boolean;
  mirrorOnly: boolean;
  mirroring: boolean;
  lastLines: string[];
  lastW: number;
  lastH: number;
}

interface HostState {
  meta: RemoteMeta;
  busy: boolean;
  clients: Set<ServerWebSocket<ClientData>>;
}

const DEFAULT_PORT = Number(process.env.BEURRE_REMOTE_PORT) || 8765;
const selfId = 'self';

export function lineToAnsi(line: BufferLine, cols: number): string {
  let result = '';
  let curFg = '';
  let curBg = '';
  let curBold = false;
  let curItalic = false;
  let curUnderline = false;

  const len = Math.min(line.length, cols);
  for (let x = 0; x < len; x++) {
    const cell = line.getCell(x);
    if (!cell) continue;
    const width = cell.getWidth();
    if (width === 0) continue;
    const char = cell.getChars() || ' ';

    let fgStr = '';
    if (cell.isFgRGB()) {
      const fgVal = cell.getFgColor();
      const r = (fgVal >> 16) & 0xff;
      const g = (fgVal >> 8) & 0xff;
      const b = fgVal & 0xff;
      fgStr = `\x1b[38;2;${r};${g};${b}m`;
    } else if (cell.isFgPalette()) {
      fgStr = `\x1b[38;5;${cell.getFgColor()}m`;
    }

    let bgStr = '';
    if (cell.isBgRGB()) {
      const bgVal = cell.getBgColor();
      const r = (bgVal >> 16) & 0xff;
      const g = (bgVal >> 8) & 0xff;
      const b = bgVal & 0xff;
      bgStr = `\x1b[48;2;${r};${g};${b}m`;
    } else if (cell.isBgPalette()) {
      bgStr = `\x1b[48;5;${cell.getBgColor()}m`;
    }

    const bold = Boolean(cell.isBold());
    const italic = Boolean(cell.isItalic());
    const underline = Boolean(cell.isUnderline());

    if (
      fgStr !== curFg ||
      bgStr !== curBg ||
      bold !== curBold ||
      italic !== curItalic ||
      underline !== curUnderline
    ) {
      let reset = '\x1b[0m';
      let attrs = '';
      if (bold) attrs += '\x1b[1m';
      if (italic) attrs += '\x1b[3m';
      if (underline) attrs += '\x1b[4m';
      result += `${reset}${attrs}${fgStr}${bgStr}`;
      curFg = fgStr;
      curBg = bgStr;
      curBold = bold;
      curItalic = italic;
      curUnderline = underline;
    }

    result += char;
  }

  if (curFg || curBg || curBold || curItalic || curUnderline) {
    result += '\x1b[0m';
  }
  return result;
}

export function diffRows(prev: string[], next: string[]): Array<{ i: number; s: string }> {
  const diffs: Array<{ i: number; s: string }> = [];
  const max = Math.max(prev.length, next.length);
  for (let i = 0; i < max; i++) {
    if (prev[i] !== next[i]) {
      diffs.push({ i, s: next[i] ?? '' });
    }
  }
  return diffs;
}

function getLocalIp(): string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const ifaceList = interfaces[name];
    if (!ifaceList) continue;
    for (const iface of ifaceList) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

interface CertCreds {
  certPem: string;
  keyPem: string;
  fingerprint: string;
  token: string;
}

function getOrGenerateCreds(): CertCreds {
  const beurreDir = getBeurreDir();
  fs.mkdirSync(beurreDir, { recursive: true });

  const certPath = path.join(beurreDir, 'remote.crt');
  const keyPath = path.join(beurreDir, 'remote.key');
  const tokenPath = path.join(beurreDir, 'remote.token');

  let certPem = '';
  let keyPem = '';

  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    certPem = fs.readFileSync(certPath, 'utf8');
    keyPem = fs.readFileSync(keyPath, 'utf8');
  } else {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date();
    cert.validity.notAfter = new Date();
    cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 10);

    const attrs = [
      { name: 'commonName', value: 'Beurre Remote' },
      { name: 'organizationName', value: 'Beurre' },
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(keys.privateKey, forge.md.sha256.create());

    certPem = forge.pki.certificateToPem(cert);
    keyPem = forge.pki.privateKeyToPem(keys.privateKey);

    fs.writeFileSync(certPath, certPem, { mode: 0o600 });
    fs.writeFileSync(keyPath, keyPem, { mode: 0o600 });
  }

  // Calculate SHA-256 fingerprint of DER certificate
  const certForge = forge.pki.certificateFromPem(certPem);
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(certForge)).getBytes();
  const fingerprint = createHash('sha256').update(Buffer.from(der, 'binary')).digest('hex');

  let token = process.env.BEURRE_REMOTE_TOKEN || '';
  if (!token) {
    if (fs.existsSync(tokenPath)) {
      token = fs.readFileSync(tokenPath, 'utf8').trim();
    } else {
      token = randomBytes(16).toString('hex');
      fs.writeFileSync(tokenPath, token, { mode: 0o600 });
    }
  }

  return { certPem, keyPem, fingerprint, token };
}

let activeHost: RemoteHostHandle | undefined;

export function getRemoteHost(): RemoteHostHandle | undefined {
  return activeHost;
}

export function stopRemoteHost(): void {
  activeHost?.stop();
  activeHost = undefined;
}

export function startRemoteHost(meta: RemoteMeta = {}): RemoteHostHandle {
  if (activeHost) return activeHost;

  const creds = getOrGenerateCreds();
  const ip = getLocalIp();

  const state: HostState = {
    meta,
    busy: false,
    clients: new Set(),
  };

  // Setup headless terminal emulator to mirror stdout
  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;
  const vt = new Terminal({ cols, rows, scrollback: 100 });

  // Bun's console.* writes straight to the fd and bypasses a monkey-patched
  // process.stdout.write, so the mirror would stay blank if we only patched
  // stdout. Tee both: raw stdout writes (working bar, editor ANSI) AND every
  // console method, applying ONLCR so a lone \n returns to column 0 in the vt
  // exactly as a cooked TTY does for the real screen.
  const teeToVt = (str: string): void => {
    try {
      vt.write(str.replace(/(?<!\r)\n/g, '\r\n'));
    } catch {}
  };

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: unknown, ...args: unknown[]): boolean => {
    const str = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    teeToVt(str);
    return (origStdoutWrite as Function)(chunk, ...args);
  };

  const origConsole = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
    clear: console.clear.bind(console),
  };
  const teeConsole = (orig: (...a: unknown[]) => void) => (...a: unknown[]): void => {
    teeToVt(utilFormat(...a) + '\n');
    orig(...a);
  };
  console.log = teeConsole(origConsole.log);
  console.info = teeConsole(origConsole.info);
  console.warn = teeConsole(origConsole.warn);
  console.error = teeConsole(origConsole.error);
  console.debug = teeConsole(origConsole.debug);
  console.clear = (): void => {
    try {
      vt.write('\x1b[2J\x1b[H');
    } catch {}
    origConsole.clear();
  };

  const dashboardPage = pwaDashboardHtml();
  const png192 = generatePngIcon(192);
  const png512 = generatePngIcon(512);

  function broadcast(msg: string): void {
    for (const ws of state.clients) {
      if (ws.readyState === 1) {
        ws.send(msg);
      }
    }
  }

  function getBufferLines(): string[] {
    const buf = vt.buffer.active;
    const res: string[] = [];
    const count = buf.length;
    for (let y = 0; y < count; y++) {
      const line = buf.getLine(y);
      res.push(line ? lineToAnsi(line, cols) : '');
    }
    return res;
  }

  const port = Number(process.env.BEURRE_REMOTE_PORT) || 8765;
  // TLS is on by default. BEURRE_REMOTE_NO_TLS=1 serves plain HTTP/WS for use
  // behind a TLS-terminating tunnel (e.g. cloudflared/ngrok) or local testing;
  // the PWA page auto-selects ws:// vs wss:// from its own origin protocol.
  const noTls = process.env.BEURRE_REMOTE_NO_TLS === '1';
  const server = Bun.serve<ClientData, undefined>({
    port,
    hostname: '0.0.0.0',
    ...(noTls ? {} : { tls: { key: creds.keyPem, cert: creds.certPem } }),
    fetch(req: Request, srv: Server): Response | undefined {
      const url = new URL(req.url);

      // PWA Manifest
      if (url.pathname === '/manifest.webmanifest' || url.pathname === '/manifest.json') {
        return new Response(JSON.stringify(PWA_MANIFEST), {
          headers: {
            'content-type': 'application/manifest+json; charset=utf-8',
            'cache-control': 'public, max-age=3600',
          },
        });
      }

      // Service Worker
      if (url.pathname === '/sw.js') {
        return new Response(SERVICE_WORKER_JS, {
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-cache',
          },
        });
      }

      // PWA Icons
      if (url.pathname === '/icon.svg') {
        return new Response(PWA_ICON_SVG, {
          headers: {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'public, max-age=86400',
          },
        });
      }

      if (url.pathname === '/icon-192.png') {
        return new Response(png192, {
          headers: {
            'content-type': 'image/png',
            'cache-control': 'public, max-age=86400',
          },
        });
      }

      if (url.pathname === '/icon-512.png') {
        return new Response(png512, {
          headers: {
            'content-type': 'image/png',
            'cache-control': 'public, max-age=86400',
          },
        });
      }

      // Check for WebSocket upgrade
      const reqToken = url.searchParams.get('token') || '';
      let isAuthorized = false;
      if (creds.token && reqToken) {
        try {
          const a = Buffer.from(creds.token);
          const b = Buffer.from(reqToken);
          isAuthorized = a.length === b.length && timingSafeEqual(a, b);
        } catch {}
      } else if (!creds.token) {
        isAuthorized = true;
      }

      const upgraded = srv.upgrade(req, {
        data: {
          bad: !isAuthorized,
          hello: false,
          mirrorOnly: false,
          mirroring: false,
          lastLines: [],
          lastW: cols,
          lastH: rows,
        },
      });

      if (upgraded) return undefined;

      // Regular GET request -> Return PWA shell
      return new Response(dashboardPage, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    },
    websocket: {
      open(ws: ServerWebSocket<ClientData>) {
        if (ws.data.bad) {
          ws.close(4001, 'Unauthorized');
          return;
        }
        state.clients.add(ws);
      },
      close(ws: ServerWebSocket<ClientData>) {
        state.clients.delete(ws);
      },
      message(ws: ServerWebSocket<ClientData>, message: string | Buffer) {
        try {
          const raw = typeof message === 'string' ? message : message.toString('utf8');
          const msg = JSON.parse(raw);

          if (msg.type === 'client_hello') {
            ws.data.hello = true;
            ws.data.mirrorOnly = Boolean(msg.mirrorOnly);
            ws.send(JSON.stringify({
              type: 'connected',
              protocolVersion: 1,
              serverName: 'Beurre',
              theme: 'butter',
            }));
            ws.send(JSON.stringify({
              type: 'session_list',
              sessions: [{ id: selfId, name: 'Active Turn', active: true }],
            }));
          } else if (msg.type === 'mirror') {
            ws.data.mirroring = Boolean(msg.on);
            if (ws.data.mirroring) {
              const current = getBufferLines();
              ws.data.lastLines = current;
              ws.send(JSON.stringify({ type: 'mirror_frame', lines: current }));
            }
          } else if (msg.type === 'mirror_input') {
            if (typeof msg.data === 'string') {
              process.stdin.emit('data', Buffer.from(msg.data, 'utf8'));
            }
          } else if (msg.type === 'prompt' || msg.type === 'steer') {
            if (typeof msg.text === 'string') {
              process.stdin.emit('data', Buffer.from(msg.text + '\r', 'utf8'));
            }
          }
        } catch (err) {
          console.error('Remote WS message error:', err);
        }
      },
    },
  });

  // Ticker to push screen mirror updates to clients
  const timer = setInterval(() => {
    if (state.clients.size === 0) return;
    const current = getBufferLines();
    for (const ws of state.clients) {
      if (!ws.data.mirroring || ws.readyState !== 1) continue;
      const diffs = diffRows(ws.data.lastLines, current);
      if (diffs.length > 0) {
        ws.data.lastLines = current;
        ws.send(JSON.stringify({
          type: 'mirror_diff',
          lineCount: current.length,
          rows: diffs,
        }));
      }
    }
  }, 100);

  const url = `${noTls ? 'ws' : 'wss'}://${ip}:${port}/?token=${creds.token}&fp=${creds.fingerprint}`;
  const dashboardUrl = `${noTls ? 'http' : 'https'}://${ip}:${port}/?token=${creds.token}&fp=${creds.fingerprint}`;

  // Print pairing info to the REAL terminal via origConsole so the big QR and
  // the token-bearing URL don't get teed into the phone mirror. The URL is
  // printed on its own line, never inside a width-boxed/truncated cell, so the
  // user can always read or copy the whole thing including the token + fp.
  const showPairing = (): void => {
    const out = origConsole.log;
    out('\n\x1b[38;2;250;204;21m┌─ 🧈 Beurre Remote (PWA & Host) ─┐\x1b[0m');
    out(`\x1b[38;2;250;204;21m│\x1b[0m Status: \x1b[32m● running\x1b[0m`);
    out(`\x1b[38;2;250;204;21m│\x1b[0m Pin:    sha256:${creds.fingerprint.slice(0, 16)}...`);
    out('\x1b[38;2;250;204;21m└─────────────────────────────────┘\x1b[0m');
    out('\nScan this QR with your phone camera to open & install the PWA:\n');
    try {
      qrcodeTerminal.generate(dashboardUrl, { small: true }, (qr: string) => out(qr));
    } catch {}
    out('\n…or type this URL into your phone browser (same Wi-Fi):\n');
    out(`  \x1b[4m${dashboardUrl}\x1b[0m\n`);
    if (!noTls) {
      out('\x1b[2mFirst visit shows a one-time "not secure" warning (self-signed cert) — tap Advanced → Proceed.\x1b[0m\n');
    }
  };
  showPairing();

  const handle: RemoteHostHandle = {
    url,
    dashboardUrl,
    fingerprint: creds.fingerprint,
    port,
    showPairing,
    stop() {
      clearInterval(timer);
      server.stop();
      process.stdout.write = origStdoutWrite;
      console.log = origConsole.log;
      console.info = origConsole.info;
      console.warn = origConsole.warn;
      console.error = origConsole.error;
      console.debug = origConsole.debug;
      console.clear = origConsole.clear;
      activeHost = undefined;
    },
    setBusy(busy: boolean) {
      state.busy = busy;
      broadcast(JSON.stringify({ type: busy ? 'turn_start' : 'turn_end' }));
    },
    setMeta(m: Partial<RemoteMeta>) {
      state.meta = { ...state.meta, ...m };
    },
  };

  activeHost = handle;
  return handle;
}
