/**
 * Progressive Web App (PWA) client for Beurre / Tern Remote.
 *
 * Provides:
 * 1. PWA HTML shell with mobile-optimized terminal mirror
 * 2. Web App Manifest (/manifest.webmanifest) for "Add to Home Screen"
 * 3. Service Worker (/sw.js) for offline caching and fast app launch
 * 4. PWA Icon (/icon.svg, /icon-192.png, /icon-512.png)
 * 5. Mobile features: Screen Wake Lock, Haptic feedback, PWA Install prompt,
 *    safe-area insets, token persistence in localStorage.
 */

export const PWA_MANIFEST = {
  name: "Beurre - Agentic Terminal",
  short_name: "Beurre",
  description: "Live terminal mirror and remote control for Beurre coding agent",
  start_url: "/?pwa=1",
  display: "standalone",
  orientation: "portrait-primary",
  background_color: "#0a0a0c",
  theme_color: "#facc15",
  categories: ["developer", "utilities"],
  icons: [
    {
      src: "/icon.svg",
      sizes: "any",
      type: "image/svg+xml",
      purpose: "any maskable"
    },
    {
      src: "/icon-192.png",
      sizes: "192x192",
      type: "image/png",
      purpose: "any"
    },
    {
      src: "/icon-512.png",
      sizes: "512x512",
      type: "image/png",
      purpose: "any maskable"
    }
  ]
};

export const PWA_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="gold" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#fde047" />
      <stop offset="50%" stop-color="#facc15" />
      <stop offset="100%" stop-color="#ca8a04" />
    </linearGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="16" stdDeviation="24" flood-color="#000" flood-opacity="0.6"/>
    </filter>
  </defs>
  <rect width="512" height="512" rx="128" fill="#121216"/>
  <!-- Glowing butter stick icon -->
  <g filter="url(#shadow)">
    <path d="M 140 180 L 320 120 L 400 180 L 220 240 Z" fill="url(#gold)" opacity="0.95" />
    <path d="M 140 180 L 220 240 L 220 370 L 140 310 Z" fill="#eab308" />
    <path d="M 220 240 L 400 180 L 400 310 L 220 370 Z" fill="#ca8a04" />
  </g>
  <!-- Minimalist 'B' glyph in melting amber -->
  <text x="256" y="445" font-family="-apple-system, system-ui, sans-serif" font-size="52" font-weight="900" fill="#fef08a" text-anchor="middle" letter-spacing="4">BEURRE</text>
</svg>`;

export const SERVICE_WORKER_JS = `// Beurre Remote Service Worker v1.0.0
const CACHE_NAME = 'beurre-pwa-v1';
const ASSETS = [
  '/',
  '/manifest.webmanifest',
  '/icon.svg'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS).catch(() => {}))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  // Only handle GET requests, let WebSocket and other methods pass straight through
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      // Return cached version or fetch from network
      return fetch(event.request).then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => cached || new Response('Offline', { status: 503 }));
    })
  );
});
`;

/**
 * Generates a minimal valid 192x192 or 512x512 PNG buffer with a butter-yellow square icon.
 */
export function generatePngIcon(size: number): Buffer {
  // We can construct a minimal valid uncompressed PNG
  const width = size;
  const height = size;

  // Simple raw RGB pixel data: dark background #121216, butter #facc15 in center
  const rowBytes = 1 + width * 4; // filter byte + RGBA
  const rawData = Buffer.alloc(rowBytes * height);

  const radius = Math.floor(size * 0.25);
  const cx = Math.floor(size / 2);
  const cy = Math.floor(size / 2);
  const butterHalf = Math.floor(size * 0.3);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowBytes;
    rawData[rowOffset] = 0; // None filter
    for (let x = 0; x < width; x++) {
      const pxOffset = rowOffset + 1 + x * 4;
      const inButter = Math.abs(x - cx) < butterHalf && Math.abs(y - cy) < butterHalf;
      if (inButter) {
        rawData[pxOffset] = 0xfa;     // R
        rawData[pxOffset + 1] = 0xcc; // G
        rawData[pxOffset + 2] = 0x15; // B
        rawData[pxOffset + 3] = 0xff; // A
      } else {
        rawData[pxOffset] = 0x12;     // R
        rawData[pxOffset + 1] = 0x12; // G
        rawData[pxOffset + 2] = 0x16; // B
        rawData[pxOffset + 3] = 0xff; // A
      }
    }
  }

  const zlib = require('node:zlib');
  const compressed = zlib.deflateSync(rawData);

  // CRC32 helper
  function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function makeChunk(type: string, data: Buffer): Buffer {
    const chunk = Buffer.alloc(8 + data.length + 4);
    chunk.writeUInt32BE(data.length, 0);
    chunk.write(type, 4, 4, 'ascii');
    data.copy(chunk, 8);
    const crcBuf = Buffer.alloc(4 + data.length);
    crcBuf.write(type, 0, 4, 'ascii');
    data.copy(crcBuf, 4);
    chunk.writeUInt32BE(crc32(crcBuf), 8 + data.length);
    return chunk;
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  // IHDR
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // 8-bit depth
  ihdrData[9] = 6; // RGBA color type
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  const ihdrChunk = makeChunk('IHDR', ihdrData);

  // IDAT
  const idatChunk = makeChunk('IDAT', compressed);

  // IEND
  const iendChunk = makeChunk('IEND', Buffer.alloc(0));

  return Buffer.concat([signature, ihdrChunk, idatChunk, iendChunk]);
}

/**
 * Generates the complete PWA client HTML.
 */
export function pwaDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<title>Beurre Remote</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/icon-192.png">
<meta name="theme-color" content="#facc15">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Beurre">
<meta name="mobile-web-app-capable" content="yes">
<meta name="description" content="Beurre Agentic Terminal Remote Control">
<style>
:root {
  --bg: #09090b;
  --panel: #121216;
  --border: #27272a;
  --text: #f4f4f5;
  --dim: #71717a;
  --accent: #facc15;
  --accent-glow: rgba(250, 204, 21, 0.25);
  --green: #4ade80;
  --red: #f87171;
  --font-mono: ui-monospace, 'Cascadia Code', 'Source Code Pro', Menlo, Consolas, monospace;
}
* { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }
html, body {
  width: 100%; height: 100%; overflow: hidden;
  background: var(--bg); color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
}
#app {
  display: flex; flex-direction: column; width: 100%; height: 100%; height: 100dvh;
}
/* Header */
#header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 12px; background: var(--panel); border-bottom: 1px solid var(--border);
  flex-shrink: 0; min-height: 44px;
}
.brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 15px; color: var(--accent); }
.brand svg { width: 22px; height: 22px; }
.status-bar { display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--dim); }
.badge { display: flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); font-size: 11px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #52525b; transition: all 0.3s; }
.dot.connected { background: var(--green); box-shadow: 0 0 8px var(--green); }
.dot.busy { background: var(--accent); box-shadow: 0 0 8px var(--accent); animation: pulse 1s infinite alternate; }
.dot.disconnected { background: var(--red); }
@keyframes pulse { from { opacity: 0.5; } to { opacity: 1; } }

.hdr-btn {
  background: none; border: 1px solid var(--border); border-radius: 6px;
  color: var(--dim); padding: 4px 8px; font-size: 11px; cursor: pointer; display: flex; align-items: center; gap: 4px;
}
.hdr-btn:active { background: rgba(255,255,255,0.1); color: var(--text); }
.hdr-btn.active { border-color: var(--accent); color: var(--accent); }

/* Install Banner */
#install-banner {
  display: none; background: #1c1917; border-bottom: 1px solid #78350f;
  padding: 8px 12px; align-items: center; justify-content: space-between; font-size: 12px;
}
#install-banner.show { display: flex; }
#install-banner button {
  background: var(--accent); color: #000; font-weight: 600; border: none;
  padding: 4px 10px; border-radius: 6px; font-size: 11px; cursor: pointer;
}

/* Terminal Screen */
#screen-wrap {
  flex: 1; overflow-y: auto; overflow-x: auto; background: var(--bg);
  padding: 8px; position: relative; -webkit-overflow-scrolling: touch;
}
#screen {
  font-family: var(--font-mono); font-size: 12px; line-height: 1.35;
  white-space: pre; word-break: normal; tab-size: 4; display: block;
}
.term-line { min-height: 1.35em; }

/* Sticky Touch Bar */
#touch-bar {
  display: flex; gap: 4px; padding: 6px 8px; background: var(--panel);
  border-top: 1px solid var(--border); overflow-x: auto; flex-shrink: 0;
  scrollbar-width: none;
}
#touch-bar::-webkit-scrollbar { display: none; }
.t-btn {
  background: rgba(255,255,255,0.06); border: 1px solid var(--border);
  color: var(--text); font-family: var(--font-mono); font-size: 12px; font-weight: 600;
  padding: 6px 10px; border-radius: 6px; min-width: 36px; text-align: center;
  user-select: none; flex-shrink: 0; cursor: pointer; transition: background 0.1s;
}
.t-btn:active { background: var(--accent); color: #000; }
.t-btn.accent { color: var(--accent); border-color: rgba(250, 204, 21, 0.4); }

/* Input Bar */
#input-bar {
  display: flex; gap: 6px; padding: 8px; background: var(--panel);
  border-top: 1px solid var(--border); flex-shrink: 0;
}
#prompt-input {
  flex: 1; background: #000; border: 1px solid var(--border); border-radius: 8px;
  color: var(--text); font-family: var(--font-mono); font-size: 14px; padding: 8px 12px;
  outline: none; transition: border-color 0.2s;
}
#prompt-input:focus { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
#send-btn {
  background: var(--accent); color: #000; border: none; border-radius: 8px;
  font-weight: 700; font-size: 14px; padding: 0 16px; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
}
#send-btn:active { filter: brightness(0.9); }
</style>
</head>
<body>
<div id="app">
  <div id="header">
    <div class="brand">
      <svg viewBox="0 0 512 512" fill="none"><rect width="512" height="512" rx="128" fill="#18181b"/><path d="M140 180 L320 120 L400 180 L220 240 Z" fill="#facc15"/><path d="M140 180 L220 240 L220 370 L140 310 Z" fill="#eab308"/><path d="M220 240 L400 180 L400 310 L220 370 Z" fill="#ca8a04"/></svg>
      <span>BEURRE</span>
    </div>
    <div class="status-bar">
      <button id="wake-btn" class="hdr-btn" title="Keep screen awake">Awake</button>
      <div class="badge">
        <div id="dot" class="dot disconnected"></div>
        <span id="status-text">Connecting</span>
      </div>
    </div>
  </div>

  <div id="install-banner">
    <span>Install Beurre as a standalone app on your phone:</span>
    <button id="pwa-install-btn">Install</button>
  </div>

  <div id="screen-wrap">
    <div id="screen"></div>
  </div>

  <div id="touch-bar">
    <button class="t-btn accent" data-key="esc">ESC</button>
    <button class="t-btn" data-key="tab">TAB</button>
    <button class="t-btn" data-key="ctrl-c">^C</button>
    <button class="t-btn" data-key="up">▲</button>
    <button class="t-btn" data-key="down">▼</button>
    <button class="t-btn" data-key="left">◀</button>
    <button class="t-btn" data-key="right">▶</button>
    <button class="t-btn" data-cmd="/help">/help</button>
    <button class="t-btn" data-cmd="/model">/model</button>
    <button class="t-btn" data-cmd="/clear">/clear</button>
  </div>

  <div id="input-bar">
    <input id="prompt-input" type="text" placeholder="Type prompt or command (/)..." autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
    <button id="send-btn">Send</button>
  </div>
</div>

<script>
// PWA Service Worker Registration
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(console.error);
  });
}

// PWA Install Prompt Handling
let deferredPrompt = null;
const installBanner = document.getElementById('install-banner');
const installBtn = document.getElementById('pwa-install-btn');

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  installBanner.classList.add('show');
});

installBtn.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  const { outcome } = await deferredPrompt.userChoice;
  if (outcome === 'accepted') installBanner.classList.remove('show');
  deferredPrompt = null;
});

// Screen Wake Lock API
let wakeLock = null;
const wakeBtn = document.getElementById('wake-btn');
async function toggleWakeLock() {
  if ('wakeLock' in navigator) {
    if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
      wakeBtn.classList.remove('active');
    } else {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeBtn.classList.add('active');
        wakeLock.addEventListener('release', () => {
          wakeLock = null;
          wakeBtn.classList.remove('active');
        });
      } catch (err) {
        console.warn('Wake lock error:', err);
      }
    }
  }
}
wakeBtn.addEventListener('click', toggleWakeLock);

// Haptic feedback
function haptic() {
  if (navigator.vibrate) {
    navigator.vibrate(10);
  }
}

// Persistent Token Storage
const urlParams = new URLSearchParams(window.location.search);
let token = urlParams.get('token');
if (token) {
  localStorage.setItem('beurre_remote_token', token);
} else {
  token = localStorage.getItem('beurre_remote_token') || '';
}

// WebSocket Connection
const dot = document.getElementById('dot');
const statusText = document.getElementById('status-text');
const screenEl = document.getElementById('screen');
const screenWrap = document.getElementById('screen-wrap');
const inputEl = document.getElementById('prompt-input');
const sendBtn = document.getElementById('send-btn');

let ws = null;
let retryDelay = 1000;
const lines = [];

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = proto + '//' + location.host + '/?token=' + encodeURIComponent(token);
  
  statusText.textContent = 'Connecting...';
  dot.className = 'dot';

  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    retryDelay = 1000;
    dot.className = 'dot connected';
    statusText.textContent = 'Connected';
    // Send client hello
    ws.send(JSON.stringify({
      type: 'client_hello',
      protocolVersion: 1,
      clientName: 'BeurrePWA',
      mirrorOnly: true,
      features: ['mirror', 'prompt']
    }));
    // Request viewport
    sendViewport();
    // Enable mirror
    ws.send(JSON.stringify({ type: 'mirror', on: true }));
  };

  ws.onclose = (e) => {
    dot.className = 'dot disconnected';
    statusText.textContent = e.code === 4001 ? 'Unauthorized' : 'Disconnected';
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 1.5, 10000);
  };

  ws.onerror = () => {
    ws.close();
  };

  ws.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      handleMessage(msg);
    } catch (err) {
      console.error('WS Parse Error:', err);
    }
  };
}

function sendViewport() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  // Estimate columns from container width
  const cols = Math.max(40, Math.floor((screenWrap.clientWidth - 16) / 7.2));
  const rows = Math.max(15, Math.floor((screenWrap.clientHeight - 16) / 16));
  ws.send(JSON.stringify({ type: 'viewport', cols, rows }));
}

window.addEventListener('resize', () => {
  sendViewport();
});

function handleMessage(msg) {
  if (msg.type === 'mirror_frame') {
    lines.length = 0;
    if (Array.isArray(msg.lines)) {
      for (let i = 0; i < msg.lines.length; i++) {
        lines[i] = msg.lines[i];
      }
    }
    renderFull();
  } else if (msg.type === 'mirror_diff') {
    if (typeof msg.lineCount === 'number') {
      lines.length = msg.lineCount;
    }
    if (Array.isArray(msg.rows)) {
      for (const r of msg.rows) {
        lines[r.i] = r.s;
      }
    }
    renderFull();
  } else if (msg.type === 'turn_start') {
    dot.className = 'dot busy';
    statusText.textContent = 'Thinking...';
  } else if (msg.type === 'turn_end') {
    dot.className = 'dot connected';
    statusText.textContent = 'Idle';
  }
}

// ANSI to HTML Parser
const BASE16 = [
  '#000000', '#dc2626', '#16a34a', '#ca8a04',
  '#2563eb', '#9333ea', '#0891b2', '#e4e4e7',
  '#52525b', '#ef4444', '#22c55e', '#facc15',
  '#3b82f6', '#a855f7', '#06b6d4', '#ffffff'
];

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function ansiToHtml(raw) {
  if (!raw) return '&nbsp;';
  let html = '';
  let fg = null;
  let bg = null;
  let bold = false;
  let italic = false;
  let underline = false;

  const parts = raw.split(/\\x1b\\[([0-9;]*)m/);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      // SGR sequence
      const codes = parts[i] ? parts[i].split(';').map(Number) : [0];
      for (let c = 0; c < codes.length; c++) {
        const code = codes[c];
        if (code === 0) {
          fg = null; bg = null; bold = false; italic = false; underline = false;
        } else if (code === 1) bold = true;
        else if (code === 3) italic = true;
        else if (code === 4) underline = true;
        else if (code >= 30 && code <= 37) fg = BASE16[code - 30];
        else if (code >= 90 && code <= 97) fg = BASE16[code - 90 + 8];
        else if (code >= 40 && code <= 47) bg = BASE16[code - 40];
        else if (code >= 100 && code <= 107) bg = BASE16[code - 100 + 8];
        else if (code === 38 && codes[c + 1] === 2) {
          fg = 'rgb(' + codes[c+2] + ',' + codes[c+3] + ',' + codes[c+4] + ')';
          c += 4;
        } else if (code === 38 && codes[c + 1] === 5) {
          const idx = codes[c + 2];
          fg = idx < 16 ? BASE16[idx] : null;
          c += 2;
        } else if (code === 39) fg = null;
        else if (code === 49) bg = null;
      }
    } else {
      const text = parts[i];
      if (!text) continue;
      let style = '';
      if (fg) style += 'color:' + fg + ';';
      if (bg) style += 'background:' + bg + ';';
      if (bold) style += 'font-weight:bold;';
      if (italic) style += 'font-style:italic;';
      if (underline) style += 'text-decoration:underline;';

      if (style) {
        html += '<span style="' + style + '">' + escapeHtml(text) + '</span>';
      } else {
        html += escapeHtml(text);
      }
    }
  }
  return html || '&nbsp;';
}

function renderFull() {
  let fullHtml = '';
  for (let i = 0; i < lines.length; i++) {
    fullHtml += '<div class="term-line">' + ansiToHtml(lines[i]) + '</div>';
  }
  screenEl.innerHTML = fullHtml;
  // Auto scroll to bottom
  screenWrap.scrollTop = screenWrap.scrollHeight;
}

// Send Input
function sendInput(text) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  haptic();
  ws.send(JSON.stringify({ type: 'prompt', text }));
}

function sendKey(rawSeq) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  haptic();
  ws.send(JSON.stringify({ type: 'mirror_input', data: rawSeq }));
}

sendBtn.addEventListener('click', () => {
  const val = inputEl.value.trim();
  if (val) {
    sendInput(val);
    inputEl.value = '';
  }
});

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const val = inputEl.value.trim();
    if (val) {
      sendInput(val);
      inputEl.value = '';
    }
  }
});

// Touch Bar Buttons
document.querySelectorAll('.t-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.key;
    const cmd = btn.dataset.cmd;
    if (cmd) {
      sendInput(cmd);
    } else if (key === 'esc') sendKey('\\x1b');
    else if (key === 'tab') sendKey('\\t');
    else if (key === 'ctrl-c') sendKey('\\x03');
    else if (key === 'up') sendKey('\\x1b[A');
    else if (key === 'down') sendKey('\\x1b[B');
    else if (key === 'left') sendKey('\\x1b[D');
    else if (key === 'right') sendKey('\\x1b[C');
  });
});

// Initialize
connect();
</script>
</body>
</html>`;
}
