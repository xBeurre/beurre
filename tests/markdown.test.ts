import { stripAnsi, stringWidth } from '../src/layout.ts';
import { describe, expect, it } from 'bun:test';
import {
  renderMarkdownBlock,
  formatThinkingBlock,
  highlightCodeBlock,
  StreamingMarkdownHighlighter,
} from '../src/markdown.ts';

describe('Markdown & Code Highlighting Engine', () => {
  it('should highlight code blocks with language headers', () => {
    const md = '```typescript\nconst message: string = "hello beurre";\n```';
    const rendered = renderMarkdownBlock(md);
    expect(rendered).toContain('typescript');
    expect(rendered).toContain('hello beurre');
  });

  it('should highlight keywords and strings in code syntax', () => {
    const lines = highlightCodeBlock('const port = 8080;\n// server port', 'javascript');
    expect(lines.length).toBe(2);
    // Should contain keyword highlighting and comment formatting
    expect(lines[0]).toContain('port');
    expect(stripAnsi(lines[1])).toContain('// server port');
  });

  it('should format thinking block in expanded mode', () => {
    const thinking = 'Planning the architecture of the TUI.\n1. Add editor\n2. Add status bar';
    const formatted = formatThinkingBlock(thinking, false);
    expect(formatted).toContain('Thinking');
    expect(formatted).toContain('Planning the architecture');
    expect(formatted).toContain('Add editor');
  });

  it('should format thinking block in collapsed mode', () => {
    const thinking = 'Short thought process for execution.';
    const formatted = formatThinkingBlock(thinking, true);
    expect(formatted).toContain('Thinking');
    expect(formatted).toContain('/think');
  });

  it('should stream code blocks and format borders with StreamingMarkdownHighlighter', () => {
    let output = '';
    const highlighter = new StreamingMarkdownHighlighter({
      onWrite: (chunk) => {
        output += chunk;
      },
    });

    highlighter.feed('Here is code:\n```ts\nconst x: number = 1;\n```\nDone.');
    highlighter.flush();

    // Strip ANSI first: syntax highlighting inserts escapes *inside* `const x`,
    // so asserting against the coloured string proves nothing.
    const plain = stripAnsi(output);
    expect(plain).toContain('ts');
    expect(plain).toContain('const x');
    expect(plain).toContain('Done.');
  });
});

describe('lightweight terminal Markdown', () => {
  const widths = [20, 40, 80, 120];
  const fits = (text: string, width: number) => {
    for (const line of text.split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(width);
  };
  const streamed = (text: string, columns: number, sizes: number[]): string => {
    let output = '';
    const renderer = new StreamingMarkdownHighlighter({ columns, onWrite: (chunk) => { output += chunk; } });
    let offset = 0;
    let index = 0;
    while (offset < text.length) {
      const size = sizes[index++ % sizes.length];
      renderer.feed(text.slice(offset, offset + size));
      offset += size;
    }
    renderer.flush();
    return output;
  };

  it('renders headings, emphasis, inline code, lists and quotes without leaking Markdown markers', () => {
    const source = '# Summary\n**Important** and *careful*; __strong__ and _gentle_.\n- Run `bun test`\n  - Keep snake_case intact\n2. Verify\n> A **quoted** observation';
    const plain = stripAnsi(renderMarkdownBlock(source));
    expect(plain).toBe('Summary\nImportant and careful; strong and gentle.\n• Run bun test\n  • Keep snake_case intact\n2. Verify\n│ A quoted observation');
  });

  it('preserves link destinations, balanced URL parentheses and literal code contents', () => {
    const source = '[Guide](https://example.test/a_(b)?q=one_two) and <https://bun.sh/docs>\n`**literal** _code_` and \\*escaped\\* and snake_case_name\nhttps://example.test/a_b_c?q=**literal**';
    const plain = stripAnsi(renderMarkdownBlock(source, { columns: 120 }));
    expect(plain).toContain('Guide (https://example.test/a_(b)?q=one_two)');
    expect(plain).toContain('https://bun.sh/docs');
    expect(plain).toContain('**literal** _code_');
    expect(plain).toContain('*escaped* and snake_case_name');
    expect(plain).toContain('https://example.test/a_b_c?q=**literal**');
  });

  for (const width of widths) {
    it(`preserves long prose, URLs and CJK/combining/code lines at ${width} columns`, () => {
      const prose = '检查界面é🧈'.repeat(16) + 'PROSE_END';
      const proseOutput = stripAnsi(renderMarkdownBlock(prose, { columns: width }));
      expect(proseOutput.replace(/\n/g, '')).toBe(prose);
      fits(proseOutput, width);
      const destination = 'https://example.test/' + 'long-path_'.repeat(13) + '?final=1';
      const link = stripAnsi(renderMarkdownBlock(`[Guide](${destination})`, { columns: width }));
      expect(link.replace(/\n/g, '')).toBe(`Guide (${destination})`);
      fits(link, width);
      const code = '  const value = "' + '检查é🧈'.repeat(18) + 'CODE_END";  ';
      const rendered = stripAnsi(renderMarkdownBlock('```typescript\n' + code + '\n```', { columns: width }));
      const body = rendered.split('\n').filter((line) => line.startsWith('│ ')).map((line) => line.slice(2)).join('');
      expect(body).toBe(code);
      expect(rendered).not.toContain('\n\n');
      fits(rendered, width);
    });

    it(`shares exactly one block/stream rendering path at ${width} columns`, () => {
      const text = '# Result\r\n**Wrap this important explanation across columns without losing emphasis.**\n- Read [the guide](https://example.test/one_(two))\n> Keep `literal **code**`.\n\n````ts\nconst n = 123; // true\n```\n  const text = "检查é🧈";\n````\nFinal _answer_.';
      const expected = renderMarkdownBlock(text, { columns: width });
      for (const sizes of [[1], [2, 7, 1, 13], [19, 5, 31]]) expect(streamed(text, width, sizes)).toBe(expected);
      const plain = stripAnsi(expected);
      expect(plain).toContain('│ ```');
      expect(plain).toContain('Final answer.');
      fits(expected, width);
    });

    it(`closes unclosed fences once without dropping the final code line at ${width} columns`, () => {
      for (const text of ['```ts\nconst x = 123;', '~~~sh\nprintf "done"\n', '```']) {
        const rendered = renderMarkdownBlock(text, { columns: width });
        expect(streamed(text, width, [1, 3, 2])).toBe(rendered);
        expect(stripAnsi(rendered).split('╭')).toHaveLength(2);
        expect(stripAnsi(rendered).split('╰')).toHaveLength(2);
        if (text.includes('const')) expect(stripAnsi(rendered).replace(/\n│ /g, '')).toContain('const x = 123;');
        fits(rendered, width);
      }
    });

    it(`keeps thinking content and a complete /think hint at ${width} columns`, () => {
      const thought = '检查'.repeat(30) + ' FINAL_DECISION';
      const expanded = stripAnsi(formatThinkingBlock(thought, false, width, '1.2s'));
      expect(expanded.split('\n').filter((line) => line.startsWith('│ ')).map((line) => line.slice(2)).join('')).toBe(thought);
      fits(expanded, width);
      const collapsed = stripAnsi(formatThinkingBlock(thought, true, width, '1.2s'));
      expect(collapsed).toContain('/think');
      expect(collapsed).not.toContain('/thi…');
      fits(collapsed, width);
    });
  }

  it('handles every two-chunk split of inline markup and a closing fence without a newline', () => {
    const text = '**bold** [link](https://x.test/a_(b)) `literal`\n```ts\nconst x = "检查🧈";\n```';
    const expected = renderMarkdownBlock(text, { columns: 40 });
    for (let split = 1; split < text.length; split++) {
      let output = '';
      const renderer = new StreamingMarkdownHighlighter({ columns: 40, onWrite: (chunk) => { output += chunk; } });
      renderer.feed(text.slice(0, split));
      renderer.feed(text.slice(split));
      renderer.flush();
      expect(output).toBe(expected);
    }
  });

  it('emits completed lines during streaming and can be flushed repeatedly between responses', () => {
    let output = '';
    const renderer = new StreamingMarkdownHighlighter({ onWrite: (chunk) => { output += chunk; } });
    renderer.feed('**First**\n');
    expect(stripAnsi(output)).toBe('First\n');
    renderer.feed('```ts\nconst x = 1;');
    renderer.flush();
    const before = output;
    renderer.flush();
    expect(output).toBe(before);
    renderer.feed('Next *response*.');
    renderer.flush();
    expect(stripAnsi(output)).toEndWith('Next response.');
  });

  it('streams stable rows of long prose before a newline without reinterpreting continuation rows as lists', () => {
    const text = 'This paragraph explains a careful approach to checking 2. important details and then **preserves emphasis** across more words before it finishes.';
    for (const width of widths) {
      const expected = renderMarkdownBlock(text, { columns: width });
      expect(streamed(text, width, [1])).toBe(expected);
      expect(streamed(text, width, [3, 9, 5])).toBe(expected);
    }
    let output = '';
    const renderer = new StreamingMarkdownHighlighter({ columns: 20, onWrite: (chunk) => { output += chunk; } });
    renderer.feed(text.slice(0, 50));
    expect(output.length).toBeGreaterThan(0);
    expect(output).toEndWith('\n');
    renderer.feed(text.slice(50));
    renderer.flush();
    expect(output).toBe(renderMarkdownBlock(text, { columns: 20 }));
  });

  it('does not mistake shorter fences or fence-like code with trailing text for a close', () => {
    const text = '````text\n```\n```` not a close\n~~~~\n````\nDone';
    const plain = stripAnsi(renderMarkdownBlock(text));
    expect(plain).toContain('│ ```\n│ ```` not a close\n│ ~~~~');
    expect(plain.split('╰')).toHaveLength(2);
    expect(plain).toEndWith('Done');
  });

  it('preserves blank lines and removes control injection across token boundaries', () => {
    const text = 'Start\n\n```txt\n\n  safe\x1b[2Jtext\x1b]52;c;injected\x07\n```\nEnd';
    const plain = stripAnsi(streamed(text, 40, [1]));
    expect(plain).toContain('Start\n\n');
    expect(plain).toContain('│ \n│   safetext');
    expect(plain).not.toContain('injected');
    expect(plain).not.toContain('\x1b');
  });
});
