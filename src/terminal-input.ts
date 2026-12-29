import { StringDecoder } from 'node:string_decoder';

export type TerminalInputEvent = { type: 'key' | 'paste'; value: string };

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/**
 * A small boundary between a byte stream and the editor's key handler. A data
 * event can contain several keys, half a CSI sequence, or half a UTF-8 character.
 * Bracketed paste is literal until its end marker, regardless of chunking.
 *
 * Unbracketed multiline bursts stay literal too. A single trailing CR and its
 * preceding text are held until the burst settles, then decoded as Enter. Thus
 * `/exit\r` works while `first\rsecond\r` never executes the first line.
 */
export class TerminalInputDecoder {
  private utf8 = new StringDecoder('utf8');
  private pending = '';
  private paste: string | null = null;
  private rawPaste = false;
  private rawText = '';

  get needsFlush(): boolean {
    return this.paste === null && (this.pending === '\x1b' ||
      (!this.pending.startsWith('\x1b') && this.pending.endsWith('\r')) || this.rawPaste);
  }

  feed(chunk: Buffer | string): TerminalInputEvent[] {
    this.pending += (typeof chunk === 'string' ? chunk : this.utf8.write(chunk)).replace(/\0/g, '');
    return this.decode(false);
  }

  /** Called after a brief idle period, not after every data event. */
  flush(): TerminalInputEvent[] {
    const events = this.decode(true);
    this.flushRaw(events);
    return events;
  }

  private flushRaw(events: TerminalInputEvent[]): void {
    if (this.rawText) events.push({ type: 'paste', value: this.rawText });
    this.rawText = '';
    this.rawPaste = false;
  }

  private decode(idle: boolean): TerminalInputEvent[] {
    const events: TerminalInputEvent[] = [];
    while (this.pending) {
      if (this.paste !== null) {
        const end = this.pending.indexOf(PASTE_END);
        if (end < 0) {
          // Retain a possible split end marker, not the whole clipboard twice.
          let keep = Math.min(PASTE_END.length - 1, this.pending.length);
          while (keep > 0 && !PASTE_END.startsWith(this.pending.slice(-keep))) keep--;
          this.paste += this.pending.slice(0, this.pending.length - keep);
          this.pending = keep ? this.pending.slice(-keep) : '';
          break;
        }
        events.push({ type: 'paste', value: this.paste + this.pending.slice(0, end) });
        this.paste = null;
        this.pending = this.pending.slice(end + PASTE_END.length);
        continue;
      }

      if (this.pending[0] === '\x1b') {
        this.flushRaw(events);
        if (this.pending === '\x1b') {
          if (idle) {
            events.push({ type: 'key', value: this.pending });
            this.pending = '';
          }
          break;
        }
        let length = 2;
        if (this.pending[1] === '[') {
          const final = this.pending.slice(2).search(/[@-~]/);
          if (final < 0) break;
          length = final + 3;
        } else if (this.pending[1] === 'O') {
          if (this.pending.length < 3) break;
          length = 3;
        }
        const sequence = this.pending.slice(0, length);
        this.pending = this.pending.slice(length);
        if (sequence === PASTE_START) this.paste = '';
        else if (sequence !== PASTE_END) events.push({ type: 'key', value: sequence });
        continue;
      }

      // Keep newlines and tabs in this span so a raw multiline paste can be
      // identified before any embedded CR is mistaken for an execution key.
      const boundary = this.pending.search(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/);
      if (boundary === 0) {
        this.flushRaw(events);
        events.push({ type: 'key', value: this.pending[0] });
        this.pending = this.pending.slice(1);
        continue;
      }
      const span = boundary < 0 ? this.pending : this.pending.slice(0, boundary);
      const trailingEnter = /^[^\r\n]*\r$/.test(span);
      if (trailingEnter && boundary < 0 && !idle && !this.rawPaste) break;
      this.pending = this.pending.slice(span.length);
      const multiline = span.length > 1 && (span.includes('\n') || (span.includes('\r') && !trailingEnter));
      if (this.rawPaste || multiline) {
        this.rawText += span;
        this.rawPaste = true;
      } else {
        for (const key of span.split(/([\t\r\n])/).filter(Boolean)) {
          events.push({ type: 'key', value: key });
        }
      }
    }
    return events;
  }
}
