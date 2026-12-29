import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringWidth } from '../src/layout.ts';

const home = mkdtempSync(path.join(os.tmpdir(), 'beurre-presentation-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const source = 'const port = 8080; const url = "https://host/true/123"; // false 456';
const sgr = /\x1b\[[\d;]*m/g;

function presentation(noColor: boolean): Record<string, string> {
  const script = `
    import { highlightCodeBlock, renderMarkdownBlock } from './src/markdown.ts';
    import { formatToolCall, formatToolResult, formatUserMessageCard, renderErrorCard, formatSteeringPromptBar } from './src/theme.ts';
    process.stdout.columns = 40;
    const hostile = 'safe\\x1b[2J\\x1b]52;c;injected\\x07text';
    process.stdout.write(JSON.stringify({
      code: highlightCodeBlock(${JSON.stringify(source)}, 'ts').join('\\n'),
      markdown: renderMarkdownBlock(${JSON.stringify('# Heading\n**Strong** *soft* `code`\n[Guide](https://bun.sh/docs)')}, { columns: 40 }),
      hostileMarkdown: renderMarkdownBlock(hostile),
      user: formatUserMessageCard(hostile),
      error: renderErrorCard('Error', hostile),
      call: formatToolCall('bash', { command: hostile }),
      result: formatToolResult(hostile),
      footer: formatSteeringPromptBar({ cols: 40, model: 'glm-5-3-flash', effort: 'high' }).join('\\n'),
    }));
  `;
  const result = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, HOME: home, BEURRE_HOME: path.join(home, '.beurre'), FORCE_COLOR: '1', NO_COLOR: noColor ? '1' : '', TERM: 'xterm-256color' },
    stdout: 'pipe', stderr: 'pipe',
  });
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.toString());
}

describe('terminal presentation color boundaries', () => {
  it('highlights source tokens once without rewriting its own ANSI escape digits', () => {
    const output = presentation(false);
    expect(output.code).toContain('\x1b[38;2;250;204;21mconst\x1b[0m');
    expect(output.code).toContain('\x1b[38;2;245;158;11m8080\x1b[0m');
    expect(output.code).toContain('\x1b[38;2;254;249;195m"https://host/true/123"\x1b[0m');
    expect(output.code.replace(sgr, '')).toBe(source);
    expect(output.markdown).toContain('\x1b[1m');
    expect(output.markdown).toContain('\x1b[3m');
    expect(output.markdown).toContain('\x1b[4m');
    for (const [key, value] of Object.entries(output)) {
      const plain = value.replace(sgr, '');
      expect(plain).not.toContain('\x1b');
      expect(plain).not.toContain('injected');
      if (key !== 'code') for (const line of value.split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(40);
    }
  });

  it('keeps NO_COLOR output entirely escape-free, with source content and URLs intact', () => {
    const output = presentation(true);
    expect(output.code).toBe(source);
    expect(output.markdown).toContain('Heading\nStrong soft code');
    expect(output.markdown).toContain('Guide (https://bun.sh/docs)');
    for (const value of Object.values(output)) {
      expect(value).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
      expect(value).not.toContain('injected');
    }
  });
});
