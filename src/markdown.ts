import { colors, sanitizeTerminalText, wrapTerminalText } from './theme.ts';
import { stringWidth, termWidth, truncate } from './layout.ts';

export interface MarkdownOptions {
  columns?: number;
}

// Tokenize the source once. Running replacement regexes over already-colored
// text re-highlighted the 38;2;250... inside our own ANSI escape sequences.
export function highlightCodeBlock(code: string, _lang = ''): string[] {
  const token = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\/.*$|^\s*#.*$|\/\*.*?\*\/)|\b(import|export|from|const|let|var|function|class|return|if|else|switch|case|default|for|while|await|async|try|catch|finally|throw|new|typeof|interface|type|def|in|with|as|pass|break|continue)\b|\b(true|false|null|undefined|True|False|None)\b|\b(0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g;
  return sanitizeTerminalText(code).split('\n').map((line) => line.replace(token, (text, str, comment, keyword, literal, number) => {
    const tint = str ? colors.butterCream : comment ? colors.darkGray : keyword ? colors.butterGold : literal ? colors.cyan : number ? colors.butterMelt : '';
    return tint + text + colors.reset;
  }));
}

export function renderMarkdownBlock(text: string, options: MarkdownOptions = {}): string {
  let output = '';
  const renderer = new StreamingMarkdownHighlighter({ ...options, onWrite: (chunk) => { output += chunk; } });
  renderer.feed(text);
  renderer.flush();
  return output;
}

const styled = (text: string, style: string): string => style ? style + text + colors.reset : text;

function closingParen(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '(') depth++;
    if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** A small, source-only inline scanner: code and URL contents are never reparsed. */
function inlineMarkdown(text: string, base = '', depth = 0): string {
  if (depth > 8) return styled(text, base);
  let out = '';
  let plain = '';
  const flush = () => { out += styled(plain, base); plain = ''; };
  for (let i = 0; i < text.length;) {
    const rest = text.slice(i);
    const escape = /^\\([\\`*_{}\[\]()#+.!>~-])/.exec(rest);
    if (escape) { plain += escape[1]; i += escape[0].length; continue; }
    // Bare URLs can contain underscores, asterisks and parentheses as data.
    const url = /^(?:https?:\/\/|mailto:)[^\s<>]+/.exec(rest);
    if (url) { flush(); out += styled(url[0], colors.cyan); i += url[0].length; continue; }
    const autoLink = /^<(https?:\/\/[^\s>]+|mailto:[^\s>]+)>/.exec(rest);
    if (autoLink) { flush(); out += styled(autoLink[1], colors.cyan); i += autoLink[0].length; continue; }
    const ticks = /^`+/.exec(rest)?.[0];
    if (ticks) {
      const end = text.indexOf(ticks, i + ticks.length);
      if (end >= 0) {
        flush();
        out += styled(text.slice(i + ticks.length, end), base + colors.butterPale);
        i = end + ticks.length;
        continue;
      }
      plain += ticks;
      i += ticks.length;
      continue;
    }
    const link = /^!?\[([^\]]*)\]\(/.exec(rest);
    if (link) {
      const start = i + link[0].length;
      const end = closingParen(text, start);
      if (end >= 0) {
        flush();
        const destination = text.slice(start, end).replace(/^<([^>]+)>$/, '$1');
        out += inlineMarkdown(link[1], base + colors.underline, depth + 1);
        // Visible destinations survive NO_COLOR, copying, and pipe output.
        if (destination !== link[1]) out += styled(` (${destination})`, colors.cyan);
        i = end + 1;
        continue;
      }
    }
    const marker = /^(\*\*|__|\*|_)/.exec(rest)?.[0];
    if (marker && !/\s/.test(text[i + marker.length] || ' ') && !(marker.includes('_') && /[\p{L}\p{N}]/u.test(text[i - 1] || ''))) {
      let end = text.indexOf(marker, i + marker.length);
      while (end >= 0 && (/\s/.test(text[end - 1]) || text[end - 1] === '\\')) end = text.indexOf(marker, end + marker.length);
      if (end > i + marker.length) {
        flush();
        out += inlineMarkdown(text.slice(i + marker.length, end), base + (marker.length === 2 ? colors.bold : colors.italic), depth + 1);
        i = end + marker.length;
        continue;
      }
    }
    plain += text[i++];
  }
  flush();
  return out;
}

function proseLine(line: string, width: number): string[] {
  const quote = /^ {0,3}> ?(.*)$/.exec(line);
  if (quote && width > 8) {
    return proseLine(quote[1], width - 2).map((row) => `${colors.butterCrust}│${colors.reset} ${row}`);
  }
  const heading = /^ {0,3}#{1,6}\s+(.+?)(?:\s+#+\s*)?$/.exec(line);
  if (heading) return wrapTerminalText(inlineMarkdown(heading[1], colors.bold + colors.butterGold), width);
  if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return [styled('─'.repeat(width), colors.mutedBox)];
  const list = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/.exec(line);
  if (list) {
    const indent = ' '.repeat(Math.min(list[1].length, Math.floor(width / 3)));
    const marker = /^\d/.test(list[2]) ? list[2] : '•';
    const prefix = `${indent}${styled(marker, colors.butterMelt)} `;
    const prefixWidth = stringWidth(prefix);
    if (prefixWidth < width - 2) {
      return wrapTerminalText(inlineMarkdown(list[3]), width - prefixWidth)
        .map((row, index) => (index ? ' '.repeat(prefixWidth) : prefix) + row);
    }
  }
  return wrapTerminalText(inlineMarkdown(line), width);
}

export function formatThinkingBlock(
  thinking: string,
  isCollapsed = false,
  cols?: number,
  durationStr?: string
): string {
  const width = Math.max(20, cols || termWidth());
  const trimmed = sanitizeTerminalText(thinking).trim();
  if (!trimmed) return '';

  const charsCount = trimmed.length;
  const tokenEst = Math.round(charsCount / 4);
  const durationLabel = durationStr ? ` · ${sanitizeTerminalText(durationStr).replace(/\n/g, ' ')}` : '';

  if (isCollapsed) {
    const tiers = [
      `Thinking · ~${tokenEst} tokens${durationLabel} · /think to expand`,
      `Thinking · ~${tokenEst} tokens · /think`,
      'Thinking · /think',
    ];
    const label = tiers.find((tier) => stringWidth(tier) <= width)!;
    const room = width - stringWidth(label) - 3;
    const preview = room >= 12 ? ` · ${truncate(trimmed.split('\n')[0], room)}` : '';
    return styled(label + preview, colors.dim + colors.butterPale);
  }
  const title = wrapTerminalText(styled(`Thinking · ~${tokenEst} tokens${durationLabel}`, colors.butterPale), width);
  const body = wrapTerminalText(trimmed, width - 2).map((line) => `${colors.mutedBox}│${colors.reset} ${styled(line, colors.dim)}`);
  return [...title, ...body].join('\n');
}

export class StreamingMarkdownHighlighter {
  private buffer = '';
  private fence: { marker: string; length: number; language: string } | null = null;
  private continuingProse = false;
  private cols: number;
  private onWrite: (chunk: string) => void;

  constructor(options: { columns?: number; onWrite?: (chunk: string) => void } = {}) {
    this.cols = Math.max(20, options.columns || termWidth());
    this.onWrite = options.onWrite || ((chunk: string) => process.stdout.write(chunk));
  }

  feed(token: string): void {
    this.buffer += token;
    let newline: number;
    const output: string[] = [];
    // Keep incomplete Markdown constructs until a logical line is complete.
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      output.push(this.renderLine(line).join('\n') + '\n');
    }
    output.push(this.drainPlainRows());
    if (output.some(Boolean)) this.onWrite(output.join(''));
  }

  flush(): void {
    const hadBuffer = this.buffer.length > 0;
    let output = hadBuffer ? this.renderLine(this.buffer).join('\n') : '';
    this.buffer = '';
    if (this.fence) {
      output += (hadBuffer ? '\n' : '') + this.codeFooter() + '\n';
      this.fence = null;
    }
    this.continuingProse = false;
    // One final write: writeAbove() places a newline after each callback, so
    // emitting the last code line and its footer separately created a gap.
    if (output) this.onWrite(output);
  }

  private drainPlainRows(): string {
    if (this.fence || (!this.continuingProse && /^(?:\s|[-+]\s|\d+[.)]\s)/.test(this.buffer))) return '';
    let output = '';
    while (this.buffer) {
      // Only commit source with no markup/control delimiters. A later token
      // cannot retroactively style these complete words; URLs and inline
      // spans stay buffered together. This keeps ordinary long prose live.
      const candidate = this.buffer.slice(0, (this.cols + 1) * 4);
      const special = candidate.search(/[\\`*_{}\[\]()#+!>~<:\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
      const safe = special < 0 ? candidate : candidate.slice(0, special);
      if (stringWidth(safe) <= this.cols) break;
      const first = wrapTerminalText(safe, this.cols)[0];
      if (!first.endsWith(' ')) break;
      output += first + '\n';
      this.buffer = this.buffer.slice(first.length);
      this.continuingProse = true;
    }
    return output;
  }

  private codeFooter(): string {
    return styled(`╰${'─'.repeat(this.cols - 2)}╯`, colors.butterCrust);
  }

  private renderLine(raw: string): string[] {
    const line = sanitizeTerminalText(raw);
    if (this.continuingProse) {
      this.continuingProse = false;
      return wrapTerminalText(inlineMarkdown(line), this.cols);
    }
    if (this.fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === this.fence.marker && close[1].length >= this.fence.length) {
        this.fence = null;
        return [this.codeFooter()];
      }
      return wrapTerminalText(highlightCodeBlock(line, this.fence.language).join('\n'), this.cols - 2, false)
        .map((row) => `${colors.butterCrust}│${colors.reset} ${row}`);
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      const language = open[2].trim() || 'code';
      this.fence = { marker: open[1][0], length: open[1].length, language };
      const labels = wrapTerminalText(language, this.cols - 6);
      const first = labels.shift()!;
      return [
        `${colors.butterCrust}╭─ ${colors.bold}${colors.butterGold}${first}${colors.reset}${colors.butterCrust} ${'─'.repeat(this.cols - stringWidth(first) - 5)}╮${colors.reset}`,
        ...labels.map((row) => `${colors.butterCrust}│${colors.reset} ${styled(row, colors.butterGold)}`),
      ];
    }
    return proseLine(line, this.cols);
  }
}
