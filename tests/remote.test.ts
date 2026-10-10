import { describe, expect, it } from 'bun:test';
import { Terminal } from '@oh-my-pi/pi-utils/vterm';
import { lineToAnsi, diffRows, startRemoteHost, stopRemoteHost } from '../src/remote.ts';
import {
  PWA_MANIFEST,
  SERVICE_WORKER_JS,
  PWA_ICON_SVG,
  pwaDashboardHtml,
  generatePngIcon,
} from '../src/remote-pwa.ts';

describe('Remote & PWA Subsystem', () => {
  describe('PWA Metadata and Assets', () => {
    it('manifest has all PWA standalone criteria', () => {
      expect(PWA_MANIFEST.name).toBe('Beurre - Agentic Terminal');
      expect(PWA_MANIFEST.display).toBe('standalone');
      expect(PWA_MANIFEST.start_url).toBe('/?pwa=1');
      expect(PWA_MANIFEST.icons.length).toBeGreaterThanOrEqual(3);
      expect(PWA_MANIFEST.icons.some(i => i.purpose?.includes('maskable'))).toBe(true);
    });

    it('service worker is non-empty and handles offline cache', () => {
      expect(SERVICE_WORKER_JS).toContain('caches.open');
      expect(SERVICE_WORKER_JS).toContain('self.addEventListener');
    });

    it('svg icon is valid', () => {
      expect(PWA_ICON_SVG).toContain('<svg');
      expect(PWA_ICON_SVG).toContain('BEURRE');
      expect(PWA_ICON_SVG).toContain('</svg>');
    });

    it('png icon generator produces valid PNG buffers with correct magic header', () => {
      const png192 = generatePngIcon(192);
      expect(png192.length).toBeGreaterThan(100);
      // PNG header: 0x89 0x50 0x4E 0x47 0x0D 0x0A 0x1A 0x0A
      expect(png192[0]).toBe(0x89);
      expect(png192[1]).toBe(0x50); // P
      expect(png192[2]).toBe(0x4e); // N
      expect(png192[3]).toBe(0x47); // G
      expect(png192[4]).toBe(0x0d);
      expect(png192[5]).toBe(0x0a);
      expect(png192[6]).toBe(0x1a);
      expect(png192[7]).toBe(0x0a);

      const png512 = generatePngIcon(512);
      expect(png512.length).toBeGreaterThan(png192.length);
    });

    it('pwa dashboard html includes manifest link, meta tags, and touch bar', () => {
      const html = pwaDashboardHtml();
      expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
      expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
      expect(html).toContain('name="theme-color" content="#facc15"');
      expect(html).toContain('id="touch-bar"');
      expect(html).toContain('id="screen"');
      expect(html).toContain('serviceWorker.register');
    });
  });

  describe('ANSI Serializer and Row Diffing', () => {
    it('serializes plain text without stray escapes', () => {
      const vt = new Terminal({ cols: 20, rows: 2 });
      vt.write('hello world');
      const line = vt.buffer.active.getLine(0)!;
      const res = lineToAnsi(line, 20);
      expect(res.trim()).toBe('hello world');
      expect(res).not.toContain('\x1b');
    });

    it('serializes truecolor SGR sequences', () => {
      const vt = new Terminal({ cols: 20, rows: 2 });
      vt.write('\x1b[38;2;250;204;21mgold\x1b[0m');
      const line = vt.buffer.active.getLine(0)!;
      const res = lineToAnsi(line, 20);
      expect(res).toContain('\x1b[38;2;250;204;21m');
      expect(res).toContain('gold');
      expect(res).toContain('\x1b[0m');
    });

    it('diffRows computes changed lines accurately', () => {
      const prev = ['line 1', 'line 2', 'line 3'];
      const next = ['line 1', 'modified line', 'line 3'];
      const diffs = diffRows(prev, next);
      expect(diffs).toEqual([{ i: 1, s: 'modified line' }]);
    });
  });

  describe('Live PWA Server & WebSocket Protocol', () => {
    it('serves PWA assets and accepts WebSocket connections', async () => {
      const testPort = 8795;
      process.env.BEURRE_REMOTE_PORT = String(testPort);
      process.env.BEURRE_REMOTE_TOKEN = 'testsecret123';

      const host = startRemoteHost({ model: 'test-model' });
      expect(host.port).toBe(testPort);

      try {
        // Test PWA Manifest HTTP endpoint
        const manifestRes = await fetch(`https://127.0.0.1:${testPort}/manifest.webmanifest`, {
          tls: { rejectUnauthorized: false },
        });
        expect(manifestRes.status).toBe(200);
        const manifestJson = await manifestRes.json();
        expect(manifestJson.name).toBe('Beurre - Agentic Terminal');

        // Test Service Worker HTTP endpoint
        const swRes = await fetch(`https://127.0.0.1:${testPort}/sw.js`, {
          tls: { rejectUnauthorized: false },
        });
        expect(swRes.status).toBe(200);
        const swText = await swRes.text();
        expect(swText).toContain('caches.open');

        // Test Icon HTTP endpoint
        const iconRes = await fetch(`https://127.0.0.1:${testPort}/icon.svg`, {
          tls: { rejectUnauthorized: false },
        });
        expect(iconRes.status).toBe(200);
        expect(iconRes.headers.get('content-type')).toContain('image/svg+xml');

        // Test PNG 192 Icon
        const pngRes = await fetch(`https://127.0.0.1:${testPort}/icon-192.png`, {
          tls: { rejectUnauthorized: false },
        });
        expect(pngRes.status).toBe(200);
        expect(pngRes.headers.get('content-type')).toBe('image/png');

        // Test PWA HTML Shell
        const htmlRes = await fetch(`https://127.0.0.1:${testPort}/`, {
          tls: { rejectUnauthorized: false },
        });
        expect(htmlRes.status).toBe(200);
        const html = await htmlRes.text();
        expect(html).toContain('Beurre Remote');

        // Test WebSocket upgrade with token
        const wsUrl = `wss://127.0.0.1:${testPort}/?token=testsecret123`;
        const ws = new WebSocket(wsUrl, {
          tls: { rejectUnauthorized: false },
        });

        const messages: any[] = [];
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => {
            ws.send(JSON.stringify({ type: 'client_hello', protocolVersion: 1 }));
          };
          ws.onmessage = (e) => {
            const data = JSON.parse(e.data as string);
            messages.push(data);
            if (data.type === 'session_list') {
              ws.send(JSON.stringify({ type: 'mirror', on: true }));
            }
            if (data.type === 'mirror_frame') {
              ws.close();
              resolve();
            }
          };
          ws.onerror = (err) => reject(err);
        });

        expect(messages.some(m => m.type === 'connected')).toBe(true);
        expect(messages.some(m => m.type === 'session_list')).toBe(true);
        expect(messages.some(m => m.type === 'mirror_frame')).toBe(true);
      } finally {
        stopRemoteHost();
      }
    }, 10000);

    it('mirrors console.log output into the frame (Bun console bypasses stdout.write)', async () => {
      // Regression: Bun's console.* writes straight to the fd, so a mirror that
      // only patched process.stdout.write stayed blank. The host must tee
      // console output into the vt. Assert a sentinel printed via console.log
      // after the host starts shows up in the mirror_frame a client receives.
      const testPort = 8796;
      process.env.BEURRE_REMOTE_PORT = String(testPort);
      process.env.BEURRE_REMOTE_TOKEN = 'mirrortoken';

      const host = startRemoteHost({ model: 'mirror-test' });
      const sentinel = `SENTINEL_${Date.now()}`;
      console.log(sentinel);

      try {
        const ws = new WebSocket(`wss://127.0.0.1:${testPort}/?token=mirrortoken`, {
          tls: { rejectUnauthorized: false },
        });
        const frame = await new Promise<string[]>((resolve, reject) => {
          ws.onopen = () => ws.send(JSON.stringify({ type: 'client_hello', protocolVersion: 1 }));
          ws.onmessage = (e) => {
            const m = JSON.parse(e.data as string);
            if (m.type === 'session_list') ws.send(JSON.stringify({ type: 'mirror', on: true }));
            if (m.type === 'mirror_frame') { ws.close(); resolve(m.lines as string[]); }
          };
          ws.onerror = (err) => reject(err);
        });
        const joined = frame.join('\n');
        expect(joined).toContain(sentinel);
      } finally {
        stopRemoteHost();
      }
    }, 10000);
  });
});
