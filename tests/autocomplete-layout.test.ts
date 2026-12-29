import { describe, expect, it } from 'bun:test';
import { createInitialEditorState, formatEditorFrame, formatEditorRepaint, handleKeyStroke } from '../src/editor.ts';
import { stringWidth, stripAnsi } from '../src/layout.ts';

describe('command composer viewport', () => {
  it('fits 20/40/80/120-column terminals and short viewports without losing the cursor', () => {
    const longMultiline = Array.from({ length: 80 }, (_, index) => `line ${index + 1}: ${'你好 🧈 text '.repeat(12)}`).join('\n');
    const drafts = ['/', '/m', '/modles', '/zzzzzzzz', '/grep foo bar', '你好 🧈 '.repeat(40), longMultiline];
    for (const cols of [20, 40, 80, 120]) {
      for (const rows of [2, 3, 4, 6, 8, 12, 24]) {
        for (const draft of drafts) {
          const state = createInitialEditorState(draft);
          const frame = formatEditorFrame(state, { cols, rows });
          expect(frame.lines.length).toBeLessThanOrEqual(Math.max(1, rows - 1));
          expect(frame.cursorRow).toBeGreaterThanOrEqual(0);
          expect(frame.cursorRow).toBeLessThan(frame.lines.length);
          expect(frame.cursorCol).toBeGreaterThanOrEqual(1);
          expect(frame.cursorCol).toBeLessThanOrEqual(cols);
          for (const line of frame.lines) {
            expect(stringWidth(line)).toBeLessThanOrEqual(cols);
            expect(line).not.toContain('\n');
            expect(line).not.toContain('\r');
          }
        }
      }
    }
  });

  it('shows one selected command with description, category, and usage when there is room', () => {
    const state = createInitialEditorState('/model');
    const frame = formatEditorFrame(state, { cols: 120, rows: 24 });
    const text = frame.lines.map(stripAnsi);
    const selected = text.filter((line) => line.startsWith('❯ '));
    expect(selected.length).toBe(1);
    expect(selected[0]).toContain('/model <id>');
    expect(selected[0]).toContain('Switch active model');
    expect(selected[0]).toContain('Models');
    expect(text.join('\n')).toContain('Enter send');
    expect(text.join('\n')).toContain('PgUp/PgDn page');
    expect(text.join('\n')).toContain('shift+tab effort');
  });

  it('reports the real selected index and offscreen counts when scrolled', () => {
    let state = createInitialEditorState('/');
    const total = state.autocompleteMatches.length;
    state.selectedAutocompleteIdx = 14;
    const frame = formatEditorFrame(state, { cols: 80, rows: 24 });
    const text = frame.lines.map(stripAnsi);
    expect(text[0]).toContain(`15/${total}`);
    expect(text[0]).toContain(`↑7 ↓${total - 15}`);
    expect(text.filter((line) => line.startsWith('❯ '))[0]).toContain(state.autocompleteMatches[14].command);
    state.selectedAutocompleteIdx = total - 1;
    const last = formatEditorFrame(state, { cols: 40, rows: 24 }).lines.map(stripAnsi);
    expect(last[0]).toContain(`${total}/${total}`);
    expect(last[0]).toContain('↓0');
  });

  it('pages by the visible list size on short terminals', () => {
    let state = createInitialEditorState('/');
    const frame = formatEditorFrame(state, { cols: 40, rows: 7 });
    expect(frame.pageSize).toBeLessThan(8);
    state.autocompletePageSize = frame.pageSize;
    state = handleKeyStroke(state, '\x1b[6~').state;
    expect(state.selectedAutocompleteIdx).toBe(frame.pageSize);
    const next = formatEditorFrame(state, { cols: 40, rows: 7 }).lines.map(stripAnsi);
    expect(next.some((line) => line.startsWith('❯ ') && line.includes(state.autocompleteMatches[state.selectedAutocompleteIdx].command))).toBe(true);
  });

  it('keeps multiline borders bounded and windows around the active line', () => {
    const state = createInitialEditorState(Array.from({ length: 100 }, (_, i) => `text ${i}`).join('\n'));
    for (const cols of [20, 40, 80, 120]) {
      const frame = formatEditorFrame(state, { cols, rows: 10 });
      const text = frame.lines.map(stripAnsi);
      expect(text[0].startsWith('╭')).toBe(true);
      expect(text[0].endsWith('╮')).toBe(true);
      expect(stringWidth(text[0])).toBe(cols);
      expect(stringWidth(text[text.length - 2])).toBe(cols);
      expect(text[frame.cursorRow]).toContain('100 ❯');
      expect(text[frame.cursorRow]).toContain('text 99');
      expect(text.join('\n')).not.toContain('Commands');
    }
  });

  it('places the cursor at the actual display column for wide and scrolled text', () => {
    const short = formatEditorFrame(createInitialEditorState('你好 🧈'), { cols: 20, rows: 24 });
    expect(short.cursorCol).toBe(10); // prefix 2 + 7 display columns, one-based
    const state = createInitialEditorState('你好 '.repeat(40));
    for (const cols of [20, 40, 80, 120]) {
      const frame = formatEditorFrame(state, { cols, rows: 24 });
      const line = stripAnsi(frame.lines[frame.cursorRow]);
      expect(line).toContain('…');
      expect(frame.cursorCol).toBe(stringWidth(line) + 1);
    }
  });

  it('never adds command ghost text when editing arguments, mid-token, or multiline', () => {
    const args = createInitialEditorState('/model with spaces');
    const middle = createInitialEditorState('/mod');
    middle.cursor = 2;
    const multiline = createInitialEditorState('/mod\nnext');
    for (const state of [args, middle, multiline]) {
      const frame = formatEditorFrame(state, { cols: 80, rows: 24 });
      const prompt = stripAnsi(frame.lines[frame.cursorRow]);
      expect(prompt).not.toContain('/models');
      expect(prompt).not.toContain('/model <id>');
    }
  });

  it('returns one complete repaint including erase and final cursor placement', () => {
    const previous = formatEditorFrame(createInitialEditorState('/'), { cols: 40, rows: 24 });
    const frame = formatEditorFrame(createInitialEditorState('/zzzzzzzz'), { cols: 40, rows: 24 });
    const repaint = formatEditorRepaint(frame, previous);
    expect(repaint.startsWith(`\x1b[${previous.cursorRow}A\r\x1b[J`)).toBe(true);
    expect(repaint).toContain(frame.lines.join('\r\n'));
    expect(repaint.endsWith(`\x1b[${frame.cursorCol}G`)).toBe(true);
  });
});
