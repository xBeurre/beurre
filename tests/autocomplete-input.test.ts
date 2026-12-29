import { describe, expect, it, spyOn } from 'bun:test';
import { BeurreEditor, createInitialEditorState, formatEditorFrame, handleKeyStroke, insertEditorPaste } from '../src/editor.ts';
import { TerminalInputDecoder, type TerminalInputEvent } from '../src/terminal-input.ts';

function apply(events: TerminalInputEvent[], initial = createInitialEditorState()) {
  let state = initial;
  const actions: string[] = [];
  const submissions: string[] = [];
  for (const event of events) {
    if (event.type === 'paste') state = insertEditorPaste(state, event.value);
    else {
      const result = handleKeyStroke(state, event.value);
      state = result.state;
      actions.push(result.action);
      if (result.action === 'submit') submissions.push(result.submittedValue!);
    }
  }
  return { state, actions, submissions };
}

describe('buffered TTY input boundary', () => {
  it('decodes /exit plus Enter in one data event as a submission', () => {
    const decoder = new TerminalInputDecoder();
    const events = [...decoder.feed(Buffer.from('/exit\r')), ...decoder.flush()];
    expect(apply(events).submissions).toEqual(['/exit']);
  });

  it('decodes coalesced text, selection, acceptance, and Shift+Tab independently', () => {
    const decoder = new TerminalInputDecoder();
    const result = apply(decoder.feed('/m\x1b[B\r\x1b[Z'));
    const chosen = createInitialEditorState('/m').autocompleteMatches[1].command;
    expect(result.state.buffer.trim()).toBe(chosen);
    expect(result.submissions).toEqual([]);
    expect(result.actions).toContain('effort_cycle');
  });

  it('buffers CSI and SS3 sequences at every byte boundary', () => {
    for (const sequence of ['\x1b[B', '\x1b[6~', '\x1b[27;2;9~', '\x1b[9;2u', '\x1bOD']) {
      for (let split = 1; split < sequence.length; split++) {
        const decoder = new TerminalInputDecoder();
        expect(decoder.feed(sequence.slice(0, split))).toEqual([]);
        expect(decoder.feed(sequence.slice(split))).toEqual([{ type: 'key', value: sequence }]);
      }
    }
  });

  it('distinguishes a standalone Escape from an incomplete escape sequence', () => {
    const escape = new TerminalInputDecoder();
    expect(escape.feed('\x1b')).toEqual([]);
    expect(escape.needsFlush).toBe(true);
    expect(escape.flush()).toEqual([{ type: 'key', value: '\x1b' }]);
    const arrow = new TerminalInputDecoder();
    arrow.feed('\x1b[');
    expect(arrow.flush()).toEqual([]);
    expect(arrow.feed('B')).toEqual([{ type: 'key', value: '\x1b[B' }]);
  });

  it('preserves bracketed multiline paste across every split, including both delimiters', () => {
    const body = '/exit\r\nsecond line\nthird\tline\0';
    const input = `\x1b[200~${body}\x1b[201~`;
    for (let split = 1; split < input.length; split++) {
      const decoder = new TerminalInputDecoder();
      const events = [...decoder.feed(input.slice(0, split)), ...decoder.feed(input.slice(split)), ...decoder.flush()];
      const result = apply(events);
      expect(result.submissions).toEqual([]);
      expect(result.state.buffer).toBe('/exit\nsecond line\nthird\tline');
    }
  });

  it('keeps text before paste and keys after its end marker', () => {
    const decoder = new TerminalInputDecoder();
    const result = apply(decoder.feed('prefix \x1b[200~body\r\nmore\x1b[201~\x1b[D!'));
    expect(result.submissions).toEqual([]);
    expect(result.state.buffer).toBe('prefix body\nmor!e');
    const submitted = apply([...decoder.feed('\r'), ...decoder.flush()], result.state);
    expect(submitted.submissions).toEqual(['prefix body\nmor!e']);
  });

  it('never submits a true bracketed paste containing only a command and Enter', () => {
    const decoder = new TerminalInputDecoder();
    const result = apply(decoder.feed('\x1b[200~/exit\r\x1b[201~'));
    expect(result.state.buffer).toBe('/exit\n');
    expect(result.submissions).toEqual([]);
  });

  it('preserves raw multiline LF, CR, and CRLF pastes rather than running their lines', () => {
    for (const input of ['/exit\nnext\n', '/exit\rnext\r', '/exit\r\nnext\r\n']) {
      const decoder = new TerminalInputDecoder();
      const result = apply([...decoder.feed(input), ...decoder.flush()]);
      expect(result.submissions).toEqual([]);
      expect(result.state.buffer).toBe('/exit\nnext\n');
    }
  });

  it('keeps newline-bearing paste bursts safe across chunks and split CRLF pairs', () => {
    for (const chunks of [
      ['/exit', '\r', 'next', '\r'],
      ['/exit\r', 'next\r'],
      ['/exit\r', '\nnext\r', '\n'],
      ['/exit\nnext\r', '\nlast\r', '\n'],
    ]) {
      const decoder = new TerminalInputDecoder();
      const result = apply([...chunks.flatMap((chunk) => decoder.feed(chunk)), ...decoder.flush()]);
      expect(result.submissions).toEqual([]);
      expect(result.state.buffer).toBe(chunks.join('').replace(/\r\n?/g, '\n'));
    }
  });

  it('preserves UTF-8 characters split across Buffer events and ignores NUL', () => {
    const input = Buffer.from('你好 🧈\0!');
    const decoder = new TerminalInputDecoder();
    const events = Array.from(input).flatMap((byte) => decoder.feed(Buffer.from([byte])));
    expect(apply(events).state.buffer).toBe('你好 🧈!');
  });
});

describe('readPrompt TTY integration', () => {
  it('submits coalesced /exit + Enter and writes erase, frame, and cursor atomically', async () => {
    const restore: (() => void)[] = [];
    const set = (object: object, key: string, value: unknown) => {
      const original = Object.getOwnPropertyDescriptor(object, key);
      Object.defineProperty(object, key, { configurable: true, value });
      restore.push(() => {
        if (original) Object.defineProperty(object, key, original);
        else Reflect.deleteProperty(object, key);
      });
    };
    const writes: string[] = [];
    const output = spyOn(process.stdout, 'write').mockImplementation((chunk) => { writes.push(String(chunk)); return true; });
    const resume = spyOn(process.stdin, 'resume').mockImplementation(() => process.stdin);
    const beforeListeners = process.stdin.listenerCount('data');
    const resizeListeners = process.stdout.listenerCount('resize');
    try {
      set(process.stdin, 'isTTY', true);
      set(process.stdout, 'isTTY', true);
      set(process.stdin, 'setRawMode', () => process.stdin);
      const editor = new BeurreEditor();
      const result = editor.readPrompt({ cols: 40, rows: 8 });
      writes.length = 0;
      process.stdin.emit('data', Buffer.from('/'));
      expect(writes.length).toBe(1);
      expect(writes[0]).toContain('\x1b[J');
      expect(writes[0]).toContain('/help');
      expect(writes[0]).toMatch(/\x1b\[\d+G$/);
      process.stdin.emit('data', Buffer.from('\x15'));
      process.stdin.emit('data', Buffer.from('/exit\r'));
      expect(await result).toBe('/exit');
      expect(editor.getHistory()).toEqual(['/exit']);

      const shortOptions = { cols: 40, rows: 7 };
      const second = editor.readPrompt(shortOptions);
      const initial = createInitialEditorState('/');
      const pageSize = formatEditorFrame(initial, shortOptions).pageSize;
      const chosen = initial.autocompleteMatches[pageSize];
      process.stdin.emit('data', Buffer.from('/\x1b[6~\t'));
      process.stdin.emit('data', Buffer.from('\r'));
      expect(await second).toBe(chosen.command + (chosen.argsHint ? ' ' : ''));
      expect(process.stdin.listenerCount('data')).toBe(beforeListeners);
      expect(process.stdout.listenerCount('resize')).toBe(resizeListeners);
    } finally {
      for (let i = 0; i < 3; i++) process.stdin.emit('data', Buffer.from('\x03'));
      output.mockRestore();
      resume.mockRestore();
      restore.reverse().forEach((undo) => undo());
    }
  });
});
