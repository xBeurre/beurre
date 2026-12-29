import { describe, expect, it } from 'bun:test';
import { createInitialEditorState, formatEditorFrame, handleKeyStroke } from '../src/editor.ts';

describe('slash composer interactions', () => {
  it('opens immediately on / and accepts the second selection on Enter before submitting', () => {
    let state = handleKeyStroke(createInitialEditorState(), '/').state;
    expect(state.autocompleteOpen).toBe(true);
    expect(state.autocompleteMatches[0].command).toBe('/help');
    state = handleKeyStroke(state, '\x1b[B').state;
    const second = state.autocompleteMatches[1].command;
    const accepted = handleKeyStroke(state, '\r');
    expect(accepted.action).toBe('none');
    expect(accepted.state.buffer.trim()).toBe(second);
    expect(accepted.state.autocompleteOpen).toBe(false);
    const submitted = handleKeyStroke(accepted.state, '\r');
    expect(submitted.action).toBe('submit');
    expect(submitted.submittedValue).toBe(accepted.state.buffer);
  });

  it('Tab accepts a selected fuzzy or description result without executing it', () => {
    for (const query of ['/modles', '/clipboard']) {
      const state = createInitialEditorState(query);
      const accepted = handleKeyStroke(state, '\t');
      expect(accepted.action).toBe('none');
      expect(accepted.state.buffer.trim()).toBe(state.autocompleteMatches[0].command);
    }
  });

  it('exact commands submit verbatim even if another suggestion is highlighted', () => {
    const state = handleKeyStroke(createInitialEditorState('/model'), '\x1b[B').state;
    expect(handleKeyStroke(state, '\r')).toMatchObject({ action: 'submit', submittedValue: '/model' });
  });

  it('preserves every argument, space, and quote when using Tab, Right, or Enter', () => {
    const text = '/grep  "foo bar"  baz ';
    let state = createInitialEditorState(text);
    expect(state.autocompleteOpen).toBe(false);
    expect(state.autocompleteMatches).toEqual([]);
    state = handleKeyStroke(state, '\t').state;
    state = handleKeyStroke(state, '\x1b[C').state;
    expect(state.buffer).toBe(text);
    expect(handleKeyStroke(state, '\r')).toMatchObject({ action: 'submit', submittedValue: text });
    const frame = formatEditorFrame(state, { cols: 80, rows: 24 });
    expect(frame.lines.join('\n')).toContain('Usage: /grep <text>');
    expect(frame.lines.join('\n')).not.toContain('Commands ·');
  });

  it('Space is literal and does not silently change a command or alias', () => {
    const state = handleKeyStroke(createInitialEditorState('/t'), ' ').state;
    expect(state.buffer).toBe('/t ');
    expect(state.autocompleteOpen).toBe(false);
  });

  it('Esc preserves the draft, Tab reopens, and the next Tab accepts', () => {
    let state = createInitialEditorState('/m');
    state = handleKeyStroke(state, '\x1b[B').state;
    const chosen = state.autocompleteMatches[1].command;
    state = handleKeyStroke(state, '\x1b').state;
    state = handleKeyStroke(state, '\x1b').state;
    expect(state.buffer).toBe('/m');
    expect(state.autocompleteOpen).toBe(false);
    state = handleKeyStroke(state, '\t').state;
    expect(state.autocompleteOpen).toBe(true);
    expect(state.buffer).toBe('/m');
    state = handleKeyStroke(state, '\t').state;
    expect(state.buffer.trim()).toBe(chosen);
    expect(handleKeyStroke(handleKeyStroke(createInitialEditorState('/m'), '\x1b').state, '\r'))
      .toMatchObject({ action: 'submit', submittedValue: '/m' });
  });

  it('clearly shows no matches, preserves the query on Esc, and accepts later edits', () => {
    let state = createInitialEditorState('/zzzzzzzz');
    expect(state.autocompleteOpen).toBe(true);
    expect(state.autocompleteMatches).toEqual([]);
    expect(formatEditorFrame(state, { cols: 20, rows: 10 }).lines.join('\n')).toContain('No commands match');
    state = handleKeyStroke(state, '\x1b').state;
    expect(state.buffer).toBe('/zzzzzzzz');
    expect(state.autocompleteOpen).toBe(false);
    state = handleKeyStroke(state, '\t').state;
    expect(state.autocompleteOpen).toBe(true);
    expect(handleKeyStroke(state, '\r').submittedValue).toBe('/zzzzzzzz');
    state = handleKeyStroke(state, '\x15').state;
    state = handleKeyStroke(state, '/help').state;
    expect(state.selectedAutocompleteIdx).toBe(0);
    expect(state.autocompleteMatches[0].command).toBe('/help');
  });

  it('cycles effort with the picker open, dismissed, or showing no matches', () => {
    for (const state of [createInitialEditorState('/'), createInitialEditorState('/zzz'), handleKeyStroke(createInitialEditorState('/m'), '\x1b').state]) {
      for (const key of ['\x1b[Z', '\x1b[9;2u', '\x1b[27;2;9~']) {
        const result = handleKeyStroke(state, key);
        expect(result.action).toBe('effort_cycle');
        expect(result.state.buffer).toBe(state.buffer);
        expect(result.state.selectedAutocompleteIdx).toBe(state.selectedAutocompleteIdx);
      }
    }
  });

  it('never completes a multiline command-looking draft', () => {
    const text = '/mod\nexplain this';
    let state = createInitialEditorState(text);
    expect(state.autocompleteOpen).toBe(false);
    state = handleKeyStroke(state, '\x1b[C').state;
    expect(state.buffer).toBe(text);
    expect(handleKeyStroke(state, '\r').submittedValue).toBe(text);
  });

  it('keeps file completion and history available', () => {
    const history = ['first draft', 'second draft'];
    let state = createInitialEditorState('my draft', history.length);
    state = handleKeyStroke(state, '\x1b[A', history).state;
    expect(state.buffer).toBe('second draft');
    state = handleKeyStroke(state, '\x1b[B', history).state;
    expect(state.buffer).toBe('my draft');
    state = createInitialEditorState('read @sr');
    state.fileMatches = [{ path: 'src/editor.ts' }];
    const accepted = handleKeyStroke(state, '\t');
    expect(accepted.state.buffer).toBe('read @src/editor.ts ');
    expect(accepted.action).toBe('none');
  });

  it('keeps explicit file mentions available within arguments and multiline drafts', () => {
    for (const text of ['/grep @src/edit', 'Please inspect\n@src/edit']) {
      const state = createInitialEditorState(text);
      expect(state.autocompleteOpen).toBe(false);
      expect(state.fileMatches?.some((file) => file.path === 'src/editor.ts')).toBe(true);
      state.fileMatches = [{ path: 'src/editor.ts' }];
      const frame = formatEditorFrame(state, { cols: 40, rows: 8 });
      expect(frame.lines.join('\n')).toContain('@src/editor.ts');
      expect(frame.lines.length).toBeLessThanOrEqual(7);
      const result = handleKeyStroke(state, '\t');
      expect(result.action).toBe('none');
      expect(result.state.buffer).toBe(text.replace('@src/edit', '@src/editor.ts '));
    }
  });

  it('ignores NUL instead of storing or executing it', () => {
    const state = createInitialEditorState('/help');
    expect(handleKeyStroke(state, '\0').state.buffer).toBe('/help');
    expect(handleKeyStroke(createInitialEditorState(), 'hi\0there').state.buffer).toBe('hithere');
  });
});
