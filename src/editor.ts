import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { colors, banner } from './theme.ts';
import { SLASH_COMMANDS, getPredictiveMatches, isCommandQuery, type SlashCommandInfo } from './predictive.ts';
import { getModelDisplayName } from './relay.ts';
import { columns, fit, listWindow, stringWidth, truncate } from './layout.ts';
import { BEURRE_VERSION } from './config.ts';
import { formatSuggestionPicker } from './command-picker.ts';
import { TerminalInputDecoder, type TerminalInputEvent } from './terminal-input.ts';

export interface EditorPromptOptions {
  promptText?: string;
  model?: string;
  cwd?: string;
  turns?: number;
  tokens?: number;
  effort?: string;
  quotaText?: string;
  user?: string;
  history?: string[];
  initialValue?: string;
  onCycleEffort?: (newEffort: string) => void;
  onAbort?: () => void;
  signal?: AbortSignal;
  cols?: number;
  rows?: number;
}

export interface EditorCoords {
  lineIdx: number;
  colIdx: number;
  lines: string[];
}

export interface FileMatchInfo {
  path: string;
  isDir?: boolean;
}

const workspaceFilesCache = new Map<string, { files: string[]; timestamp: number }>();

/** Render the compact prompt footer without cutting a hint in the middle. */
export function formatPromptFooter(options: {
  cols: number;
  model?: string;
  effort?: string;
  quotaText?: string;
  user?: string;
  pickerOpen?: boolean;
}): string {
  const width = Math.max(1, options.cols);
  const modelName = options.model ? getModelDisplayName(options.model) : 'Beurre';
  const effortTag = (options.effort || 'high').toLowerCase();
  const rightStatus = [options.user, modelName, effortTag, options.quotaText]
    .filter(Boolean)
    .join(` ${colors.dim}·${colors.reset} `);
  const candidates = options.pickerOpen ? [
    ['esc close', 'shift+tab effort'], ['shift+tab effort'], ['esc close'],
  ] : [
    ['enter send', 'tab complete', 'shift+tab effort'],
    ['tab complete', 'shift+tab effort'],
    ['enter send', 'tab complete'], ['enter send'],
  ];

  for (const parts of candidates) {
    const left = parts.join('  •  ');
    if (stringWidth(left) + stringWidth(rightStatus) + 2 <= width) {
      return columns(`${colors.dim}${left}${colors.reset}`, rightStatus, width);
    }
  }
  // Keep hints whole on narrow terminals. Identity is secondary to the keys.
  const compactHint = options.pickerOpen ? 'esc close' : 'enter send';
  if (stringWidth(compactHint) + effortTag.length + 2 <= width) {
    return columns(`${colors.dim}${compactHint}${colors.reset}`, effortTag, width);
  }
  return truncate(`${colors.dim}${compactHint}${colors.reset}`, width);
}

export function getWorkspaceFiles(cwd = process.cwd()): string[] {
  const now = Date.now();
  const cached = workspaceFilesCache.get(cwd);
  if (cached && now - cached.timestamp < 5000) {
    return cached.files;
  }
  const fileSet = new Set<string>();
  try {
    const gitFiles = execSync('git ls-files --cached --others --exclude-standard 2>/dev/null', { cwd, encoding: 'utf-8', timeout: 800 }).split('\n');
    for (const f of gitFiles) {
      const trimmed = f.trim();
      if (trimmed && !trimmed.startsWith('.git/')) {
        fileSet.add(trimmed);
        // Discover directory prefixes
        const parts = trimmed.split('/');
        for (let i = 1; i < parts.length; i++) {
          fileSet.add(parts.slice(0, i).join('/') + '/');
        }
      }
    }
  } catch {}

  if (fileSet.size === 0) {
    const walk = (dir: string, depth: number) => {
      if (depth > 3) return;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist' || e.name === 'target') continue;
          const rel = path.relative(cwd, path.join(dir, e.name));
          if (e.isDirectory()) {
            fileSet.add(rel + '/');
            walk(path.join(dir, e.name), depth + 1);
          } else {
            fileSet.add(rel);
          }
        }
      } catch {}
    };
    walk(cwd, 0);
  }

  const files = Array.from(fileSet);
  workspaceFilesCache.set(cwd, { files, timestamp: now });
  return files;
}

export function getFileMatches(query: string, cwd = process.cwd()): FileMatchInfo[] {
  const files = getWorkspaceFiles(cwd);
  const q = query.toLowerCase().trim();
  if (!q) {
    return files.slice(0, 10).map((f) => ({ path: f, isDir: f.endsWith('/') }));
  }
  const prefixMatches: string[] = [];
  const subMatches: string[] = [];
  for (const f of files) {
    const lower = f.toLowerCase();
    if (lower.startsWith(q)) {
      prefixMatches.push(f);
    } else if (lower.includes(q)) {
      subMatches.push(f);
    }
  }
  return [...prefixMatches, ...subMatches]
    .slice(0, 10)
    .map((f) => ({ path: f, isDir: f.endsWith('/') }));
}

export function getBuffer2DCoords(buffer: string, cursor: number): EditorCoords {
  const lines = buffer.split('\n');
  let charCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineLen = lines[i].length;
    if (cursor <= charCount + lineLen) {
      return {
        lineIdx: i,
        colIdx: cursor - charCount,
        lines,
      };
    }
    charCount += lineLen + 1; // +1 for the '\n'
  }
  return {
    lineIdx: Math.max(0, lines.length - 1),
    colIdx: lines[lines.length - 1]?.length ?? 0,
    lines,
  };
}

export function getCursorFrom2DCoords(lines: string[], lineIdx: number, colIdx: number): number {
  const targetLine = Math.max(0, Math.min(lineIdx, lines.length - 1));
  let cursor = 0;
  for (let i = 0; i < targetLine; i++) {
    cursor += lines[i].length + 1;
  }
  const maxCol = lines[targetLine]?.length ?? 0;
  cursor += Math.max(0, Math.min(colIdx, maxCol));
  return cursor;
}

export function findWordBoundaryLeft(buffer: string, cursor: number): number {
  if (cursor <= 0) return 0;
  let idx = cursor;
  // Skip trailing spaces
  while (idx > 0 && /\s/.test(buffer[idx - 1])) {
    idx--;
  }
  // Move to start of word
  while (idx > 0 && !/\s/.test(buffer[idx - 1])) {
    idx--;
  }
  return idx;
}

export function findWordBoundaryRight(buffer: string, cursor: number): number {
  if (cursor >= buffer.length) return buffer.length;
  let idx = cursor;
  // Skip leading non-spaces
  while (idx < buffer.length && !/\s/.test(buffer[idx])) {
    idx++;
  }
  // Skip spaces
  while (idx < buffer.length && /\s/.test(buffer[idx])) {
    idx++;
  }
  return idx;
}

export interface EditorState {
  buffer: string;
  cursor: number;
  historyPos: number;
  savedDraft: string;
  autocompleteMatches: SlashCommandInfo[];
  selectedAutocompleteIdx: number;
  autocompleteOpen: boolean;
  autocompleteQuery?: string;
  autocompletePageSize?: number;
  fileMatches?: FileMatchInfo[];
  selectedFileIdx?: number;
  isSearchingHistory?: boolean;
  historySearchQuery?: string;
  historySearchMatches?: string[];
  historySearchMatchIdx?: number;
  inPasteMode: boolean;
  pasteBuffer: string;
}

export function syncSuggestions(s: EditorState, reopen = false): void {
  if (isCommandQuery(s.buffer)) {
    if (s.autocompleteQuery !== s.buffer) {
      s.selectedAutocompleteIdx = 0;
      s.autocompleteOpen = true;
    }
    if (reopen) s.autocompleteOpen = true;
    s.autocompleteQuery = s.buffer;
    s.autocompleteMatches = s.autocompleteOpen ? getPredictiveMatches(s.buffer) : [];
    s.selectedAutocompleteIdx = Math.max(0, Math.min(s.selectedAutocompleteIdx, s.autocompleteMatches.length - 1));
    s.fileMatches = undefined;
    s.selectedFileIdx = 0;
    return;
  }
  s.autocompleteMatches = [];
  s.autocompleteOpen = false;
  s.autocompleteQuery = undefined;

  // Check for @ file mentions
  const beforeCursor = s.buffer.slice(0, s.cursor);
  const atIdx = beforeCursor.lastIndexOf('@');
  if (atIdx >= 0) {
    if (atIdx === 0 || /\s/.test(beforeCursor[atIdx - 1])) {
      const query = beforeCursor.slice(atIdx + 1);
      if (!/\s/.test(query)) {
        const matches = getFileMatches(query);
        if (matches.length > 0) {
          s.fileMatches = matches;
          if (s.selectedFileIdx === undefined || s.selectedFileIdx >= matches.length) {
            s.selectedFileIdx = 0;
          }
          return;
        }
      }
    }
  }
  s.fileMatches = undefined;
  s.selectedFileIdx = 0;
}

export function createInitialEditorState(initialValue = '', historyLength = 0): EditorState {
  const s: EditorState = {
    buffer: initialValue,
    cursor: initialValue.length,
    historyPos: historyLength,
    savedDraft: initialValue,
    autocompleteMatches: [],
    selectedAutocompleteIdx: 0,
    autocompleteOpen: false,
    inPasteMode: false,
    pasteBuffer: '',
  };
  syncSuggestions(s);
  return s;
}

export interface KeyResult {
  state: EditorState;
  action: 'none' | 'submit' | 'abort' | 'exit' | 'effort_cycle' | 'clear_screen';
  submittedValue?: string;
}

/** Literal paste insertion: normalize line endings, never execute pasted keys. */
export function insertEditorPaste(state: EditorState, text: string): EditorState {
  const s = { ...state };
  const pasted = text.replace(/\r\n?/g, '\n').replace(/\0/g, '');
  s.buffer = s.buffer.slice(0, s.cursor) + pasted + s.buffer.slice(s.cursor);
  s.cursor += pasted.length;
  syncSuggestions(s);
  return s;
}

function dismissCommands(s: EditorState): void {
  s.autocompleteOpen = false;
  s.autocompleteMatches = [];
}

function acceptCommand(s: EditorState): boolean {
  if (!s.autocompleteOpen || !isCommandQuery(s.buffer)) return false;
  const selected = s.autocompleteMatches[s.selectedAutocompleteIdx];
  if (!selected) return false;
  s.buffer = selected.command + (selected.argsHint ? ' ' : '');
  s.cursor = s.buffer.length;
  syncSuggestions(s);
  dismissCommands(s);
  return true;
}

export function handleKeyStroke(
  state: EditorState,
  keyStr: string,
  history: string[] = []
): KeyResult {
  const s: EditorState = { ...state };
  keyStr = keyStr.replace(/\0/g, '');
  if (!keyStr) return { state: s, action: 'none' };

  // Handle bracketed paste start
  if (keyStr.includes('\x1b[200~')) {
    s.inPasteMode = true;
    s.pasteBuffer = '';
    const parts = keyStr.split('\x1b[200~');
    let remaining = parts.slice(1).join('\x1b[200~');
    if (remaining.includes('\x1b[201~')) {
      const pasteParts = remaining.split('\x1b[201~');
      const pastedContent = pasteParts[0].replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      s.buffer = s.buffer.slice(0, s.cursor) + pastedContent + s.buffer.slice(s.cursor);
      s.cursor += pastedContent.length;
      s.inPasteMode = false;
      s.pasteBuffer = '';
      syncSuggestions(s);
      return { state: s, action: 'none' };
    } else {
      s.pasteBuffer = remaining;
      return { state: s, action: 'none' };
    }
  }

  // Handle bracketed paste continuation and end
  if (s.inPasteMode) {
    if (keyStr.includes('\x1b[201~')) {
      const parts = keyStr.split('\x1b[201~');
      s.pasteBuffer += parts[0];
      const pastedContent = s.pasteBuffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      s.buffer = s.buffer.slice(0, s.cursor) + pastedContent + s.buffer.slice(s.cursor);
      s.cursor += pastedContent.length;
      s.inPasteMode = false;
      s.pasteBuffer = '';
      syncSuggestions(s);
      return { state: s, action: 'none' };
    } else {
      s.pasteBuffer += keyStr;
      return { state: s, action: 'none' };
    }
  }

  // History search mode (Ctrl+R interactive reverse-i-search)
  if (s.isSearchingHistory) {
    if (keyStr === '\x12') {
      // Ctrl+R again: cycle to next matching history item
      const matches = s.historySearchMatches || [];
      if (matches.length > 0) {
        s.historySearchMatchIdx = ((s.historySearchMatchIdx ?? 0) + 1) % matches.length;
      }
      return { state: s, action: 'none' };
    }
    if (keyStr === '\x1b[A') {
      // Up arrow: previous match
      const matches = s.historySearchMatches || [];
      if (matches.length > 0) {
        s.historySearchMatchIdx = (s.historySearchMatchIdx ?? 0) <= 0 ? matches.length - 1 : (s.historySearchMatchIdx ?? 0) - 1;
      }
      return { state: s, action: 'none' };
    }
    if (keyStr === '\x1b[B') {
      // Down arrow: next match
      const matches = s.historySearchMatches || [];
      if (matches.length > 0) {
        s.historySearchMatchIdx = ((s.historySearchMatchIdx ?? 0) + 1) % matches.length;
      }
      return { state: s, action: 'none' };
    }
    if (keyStr === '\x1b[D' || keyStr === '\x1b[C') {
      // Left/Right arrow: accept match and place cursor for editing
      const match = s.historySearchMatches?.[s.historySearchMatchIdx ?? 0];
      if (match) {
        s.buffer = match;
        s.cursor = keyStr === '\x1b[D' ? Math.max(0, match.length - 1) : match.length;
      } else {
        s.buffer = s.savedDraft;
        s.cursor = s.savedDraft.length;
      }
      s.isSearchingHistory = false;
      s.historySearchMatches = undefined;
      syncSuggestions(s);
      return { state: s, action: 'none' };
    }
    if (keyStr === '\r' || keyStr === '\n' || keyStr === '\t') {
      // Enter or Tab: accept selected history match (or restore draft if none)
      const match = s.historySearchMatches?.[s.historySearchMatchIdx ?? 0];
      if (match) {
        s.buffer = match;
        s.cursor = match.length;
      } else {
        s.buffer = s.savedDraft;
        s.cursor = s.savedDraft.length;
      }
      s.isSearchingHistory = false;
      s.historySearchMatches = undefined;
      syncSuggestions(s);
      return { state: s, action: 'none' };
    }
    if (keyStr === '\x1b' || keyStr === '\x07' || keyStr === '\x03') {
      // Esc, Ctrl+G, or Ctrl+C: cancel search and restore draft
      s.buffer = s.savedDraft;
      s.cursor = s.savedDraft.length;
      s.isSearchingHistory = false;
      s.historySearchMatches = undefined;
      syncSuggestions(s);
      return { state: s, action: 'none' };
    }
    if (keyStr === '\x7f' || keyStr === '\x08') {
      // Backspace in search
      const curQ = s.historySearchQuery || '';
      s.historySearchQuery = curQ.slice(0, -1);
      const q = s.historySearchQuery.toLowerCase();
      s.historySearchMatches = history.filter((h) => h.toLowerCase().includes(q)).reverse();
      s.historySearchMatchIdx = 0;
      return { state: s, action: 'none' };
    }
    if (!keyStr.startsWith('\x1b') && keyStr.length >= 1 && keyStr.charCodeAt(0) >= 32) {
      s.historySearchQuery = (s.historySearchQuery || '') + keyStr;
      const q = s.historySearchQuery.toLowerCase();
      s.historySearchMatches = history.filter((h) => h.toLowerCase().includes(q)).reverse();
      s.historySearchMatchIdx = 0;
      return { state: s, action: 'none' };
    }
    return { state: s, action: 'none' };
  }

  // Ctrl+R trigger
  if (keyStr === '\x12') {
    s.isSearchingHistory = true;
    s.savedDraft = s.buffer;
    s.historySearchQuery = '';
    s.historySearchMatches = [...history].reverse().filter((h) => h.trim().length > 0);
    s.historySearchMatchIdx = 0;
    return { state: s, action: 'none' };
  }

  // Ctrl+L: clear screen
  if (keyStr === '\x0c') {
    return { state: s, action: 'clear_screen' };
  }

  // Alt+D: delete word right
  if (keyStr === '\x1bd') {
    const nextBoundary = findWordBoundaryRight(s.buffer, s.cursor);
    s.buffer = s.buffer.slice(0, s.cursor) + s.buffer.slice(nextBoundary);
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Ctrl+T: transpose characters
  if (keyStr === '\x14') {
    if (s.cursor >= 2) {
      const c1 = s.buffer[s.cursor - 2];
      const c2 = s.buffer[s.cursor - 1];
      s.buffer = s.buffer.slice(0, s.cursor - 2) + c2 + c1 + s.buffer.slice(s.cursor);
      syncSuggestions(s);
    }
    return { state: s, action: 'none' };
  }

  // Shift+Tab effort slider (\x1b[Z backtab, \x1b[27;2;9~, \x1b[9;2u)
  if (keyStr === '\x1b[Z' || keyStr === '\x1b[27;2;9~' || keyStr === '\x1b[9;2u') {
    return { state: s, action: 'effort_cycle' };
  }

  // Ctrl+C
  if (keyStr === '\x03') {
    if (s.fileMatches && s.fileMatches.length > 0) {
      s.fileMatches = undefined;
      return { state: s, action: 'none' };
    }
    if (s.autocompleteOpen) {
      dismissCommands(s);
      return { state: s, action: 'none' };
    }
    if (s.buffer.length > 0) {
      s.buffer = '';
      s.cursor = 0;
      dismissCommands(s);
      s.autocompleteQuery = undefined;
      s.fileMatches = undefined;
      return { state: s, action: 'none' };
    }
    return { state: s, action: 'abort' };
  }

  // Ctrl+D
  if (keyStr === '\x04') {
    if (s.buffer.length === 0) {
      return { state: s, action: 'exit' };
    }
    // Delete char under cursor
    if (s.cursor < s.buffer.length) {
      s.buffer = s.buffer.slice(0, s.cursor) + s.buffer.slice(s.cursor + 1);
      syncSuggestions(s);
    }
    return { state: s, action: 'none' };
  }

  // Alt+Enter (\x1b\r or \x1b\n) or Shift+Enter (\x1b[13;2u, \x1b[27;2;13~) or Ctrl+J (\x0a)
  const isAltEnter = keyStr === '\x1b\r' || keyStr === '\x1b\n' || keyStr === '\x1b[13;2u' || keyStr === '\x1b[27;2;13~' || keyStr === '\x0a';
  if (isAltEnter) {
    s.buffer = s.buffer.slice(0, s.cursor) + '\n' + s.buffer.slice(s.cursor);
    s.cursor++;
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Standard Enter (\r or \n)
  if (keyStr === '\r' || keyStr === '\n') {
    // If selecting file mention
    if (s.fileMatches && s.fileMatches.length > 0) {
      const chosen = s.fileMatches[s.selectedFileIdx ?? 0];
      if (chosen) {
        const atIdx = s.buffer.lastIndexOf('@', s.cursor - 1);
        if (atIdx >= 0) {
          const isDir = chosen.isDir || chosen.path.endsWith('/');
          const suffix = isDir ? '' : ' ';
          s.buffer = s.buffer.slice(0, atIdx) + '@' + chosen.path + suffix + s.buffer.slice(s.cursor);
          s.cursor = atIdx + 1 + chosen.path.length + suffix.length;
          if (isDir) {
            syncSuggestions(s);
          } else {
            s.fileMatches = undefined;
          }
          return { state: s, action: 'none' };
        }
      }
    }

    // If user ended line with backslash '\', turn it into a newline
    if (s.cursor > 0 && s.buffer[s.cursor - 1] === '\\') {
      s.buffer = s.buffer.slice(0, s.cursor - 1) + '\n' + s.buffer.slice(s.cursor);
      syncSuggestions(s);
      return { state: s, action: 'none' };
    }

    // The highlighted partial command is an offer, never an execution.
    // Exact commands, argument strings, and dismissed searches submit verbatim.
    const exact = SLASH_COMMANDS.some((command) => command.command === s.buffer.toLowerCase());
    if (!exact && acceptCommand(s)) {
      return { state: s, action: 'none' };
    }
    dismissCommands(s);
    return { state: s, action: 'submit', submittedValue: s.buffer };
  }

  // Tab
  if (keyStr === '\t') {
    // If selecting file mention
    if (s.fileMatches && s.fileMatches.length > 0) {
      const chosen = s.fileMatches[s.selectedFileIdx ?? 0];
      if (chosen) {
        const atIdx = s.buffer.lastIndexOf('@', s.cursor - 1);
        if (atIdx >= 0) {
          const isDir = chosen.isDir || chosen.path.endsWith('/');
          const suffix = isDir ? '' : ' ';
          s.buffer = s.buffer.slice(0, atIdx) + '@' + chosen.path + suffix + s.buffer.slice(s.cursor);
          s.cursor = atIdx + 1 + chosen.path.length + suffix.length;
          if (isDir) {
            syncSuggestions(s);
          } else {
            s.fileMatches = undefined;
          }
          return { state: s, action: 'none' };
        }
      }
    }

    if (acceptCommand(s)) return { state: s, action: 'none' };
    if (s.buffer.startsWith('/')) {
      // After Esc, the first Tab reopens; the next Tab accepts. Argument
      // text is never replaced or indented by command completion.
      syncSuggestions(s, true);
      return { state: s, action: 'none' };
    } else {
      syncSuggestions(s, true);
      if (s.fileMatches?.length) return { state: s, action: 'none' };
      // Indent 2 spaces
      s.buffer = s.buffer.slice(0, s.cursor) + '  ' + s.buffer.slice(s.cursor);
      s.cursor += 2;
      return { state: s, action: 'none' };
    }
  }

  // Escape
  if (keyStr === '\x1b') {
    if (s.fileMatches && s.fileMatches.length > 0) {
      s.fileMatches = undefined;
      return { state: s, action: 'none' };
    }
    dismissCommands(s);
    return { state: s, action: 'none' };
  }

  // Up arrow: \x1b[A or \x1bOA
  if (keyStr === '\x1b[A' || keyStr === '\x1bOA') {
    if (s.fileMatches && s.fileMatches.length > 0) {
      s.selectedFileIdx = (s.selectedFileIdx ?? 0) <= 0
        ? s.fileMatches.length - 1
        : (s.selectedFileIdx ?? 0) - 1;
      return { state: s, action: 'none' };
    }

    if (s.autocompleteMatches.length > 0) {
      s.selectedAutocompleteIdx =
        s.selectedAutocompleteIdx <= 0
          ? s.autocompleteMatches.length - 1
          : s.selectedAutocompleteIdx - 1;
      return { state: s, action: 'none' };
    }

    const coords = getBuffer2DCoords(s.buffer, s.cursor);
    if (coords.lineIdx > 0) {
      s.cursor = getCursorFrom2DCoords(coords.lines, coords.lineIdx - 1, coords.colIdx);
      return { state: s, action: 'none' };
    }

    // History navigation
    if (history.length > 0 && s.historyPos > 0) {
      if (s.historyPos === history.length) {
        s.savedDraft = s.buffer;
      }
      s.historyPos--;
      s.buffer = history[s.historyPos];
      s.cursor = s.buffer.length;
      syncSuggestions(s);
    }
    return { state: s, action: 'none' };
  }

  // PageUp in autocomplete: \x1b[5~
  if (keyStr === '\x1b[5~') {
    if (s.fileMatches?.length) {
      s.selectedFileIdx = Math.max(0, (s.selectedFileIdx ?? 0) - (s.autocompletePageSize ?? 8));
      return { state: s, action: 'none' };
    }
    if (s.autocompleteMatches.length > 0) {
      s.selectedAutocompleteIdx = Math.max(0, s.selectedAutocompleteIdx - (s.autocompletePageSize ?? 8));
      return { state: s, action: 'none' };
    }
  }

  // PageDown in autocomplete: \x1b[6~
  if (keyStr === '\x1b[6~') {
    if (s.fileMatches?.length) {
      s.selectedFileIdx = Math.min(s.fileMatches.length - 1, (s.selectedFileIdx ?? 0) + (s.autocompletePageSize ?? 8));
      return { state: s, action: 'none' };
    }
    if (s.autocompleteMatches.length > 0) {
      s.selectedAutocompleteIdx = Math.min(s.autocompleteMatches.length - 1, s.selectedAutocompleteIdx + (s.autocompletePageSize ?? 8));
      return { state: s, action: 'none' };
    }
  }

  // Down arrow: \x1b[B or \x1bOB
  if (keyStr === '\x1b[B' || keyStr === '\x1bOB') {
    if (s.fileMatches && s.fileMatches.length > 0) {
      s.selectedFileIdx = ((s.selectedFileIdx ?? 0) + 1) % s.fileMatches.length;
      return { state: s, action: 'none' };
    }

    if (s.autocompleteMatches.length > 0) {
      s.selectedAutocompleteIdx =
        (s.selectedAutocompleteIdx + 1) % s.autocompleteMatches.length;
      return { state: s, action: 'none' };
    }

    const coords = getBuffer2DCoords(s.buffer, s.cursor);
    if (coords.lineIdx < coords.lines.length - 1) {
      s.cursor = getCursorFrom2DCoords(coords.lines, coords.lineIdx + 1, coords.colIdx);
      return { state: s, action: 'none' };
    }

    // History navigation
    if (s.historyPos < history.length) {
      s.historyPos++;
      if (s.historyPos === history.length) {
        s.buffer = s.savedDraft;
      } else {
        s.buffer = history[s.historyPos];
      }
      s.cursor = s.buffer.length;
      syncSuggestions(s);
    }
    return { state: s, action: 'none' };
  }

  // Left arrow: \x1b[D or \x1bOD
  if (keyStr === '\x1b[D' || keyStr === '\x1bOD') {
    if (s.cursor > 0) {
      s.cursor--;
    }
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Right arrow: \x1b[C or \x1bOC
  if (keyStr === '\x1b[C' || keyStr === '\x1bOC') {
    if (s.cursor < s.buffer.length) {
      s.cursor++;
      syncSuggestions(s);
    } else if (s.autocompleteMatches.length > 0) {
      const selected = s.autocompleteMatches[s.selectedAutocompleteIdx];
      if (selected && selected.command.startsWith(s.buffer)) {
        acceptCommand(s);
      }
    }
    return { state: s, action: 'none' };
  }

  // Home: \x1b[H, \x1bOH, \x1b[1~, Ctrl+A (\x01)
  if (keyStr === '\x1b[H' || keyStr === '\x1bOH' || keyStr === '\x1b[1~' || keyStr === '\x01') {
    const coords = getBuffer2DCoords(s.buffer, s.cursor);
    if (coords.colIdx === 0) {
      s.cursor = 0;
    } else {
      s.cursor = getCursorFrom2DCoords(coords.lines, coords.lineIdx, 0);
    }
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // End: \x1b[F, \x1bOF, \x1b[4~, Ctrl+E (\x05)
  if (keyStr === '\x1b[F' || keyStr === '\x1bOF' || keyStr === '\x1b[4~' || keyStr === '\x05') {
    const coords = getBuffer2DCoords(s.buffer, s.cursor);
    const lineLen = coords.lines[coords.lineIdx]?.length ?? 0;
    if (coords.colIdx === lineLen) {
      s.cursor = s.buffer.length;
    } else {
      s.cursor = getCursorFrom2DCoords(coords.lines, coords.lineIdx, lineLen);
    }
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Word left: Alt+Left (\x1b[1;3D, \x1b[1;5D, \x1bb)
  if (keyStr === '\x1b[1;3D' || keyStr === '\x1b[1;5D' || keyStr === '\x1bb') {
    s.cursor = findWordBoundaryLeft(s.buffer, s.cursor);
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Word right: Alt+Right (\x1b[1;3C, \x1b[1;5C, \x1bf)
  if (keyStr === '\x1b[1;3C' || keyStr === '\x1b[1;5C' || keyStr === '\x1bf') {
    s.cursor = findWordBoundaryRight(s.buffer, s.cursor);
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Alt+Backspace / Ctrl+W (\x17 or \x1b\x7f) - delete previous word
  if (keyStr === '\x17' || keyStr === '\x1b\x7f') {
    const newCursor = findWordBoundaryLeft(s.buffer, s.cursor);
    s.buffer = s.buffer.slice(0, newCursor) + s.buffer.slice(s.cursor);
    s.cursor = newCursor;
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Ctrl+U (kill to beginning of line)
  if (keyStr === '\x15') {
    const coords = getBuffer2DCoords(s.buffer, s.cursor);
    const lineStart = getCursorFrom2DCoords(coords.lines, coords.lineIdx, 0);
    s.buffer = s.buffer.slice(0, lineStart) + s.buffer.slice(s.cursor);
    s.cursor = lineStart;
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Ctrl+K (kill to end of line)
  if (keyStr === '\x0b') {
    const coords = getBuffer2DCoords(s.buffer, s.cursor);
    const lineLen = coords.lines[coords.lineIdx]?.length ?? 0;
    const lineEnd = getCursorFrom2DCoords(coords.lines, coords.lineIdx, lineLen);
    s.buffer = s.buffer.slice(0, s.cursor) + s.buffer.slice(lineEnd);
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Backspace: \x7f or \x08
  if (keyStr === '\x7f' || keyStr === '\x08') {
    if (s.cursor > 0) {
      s.buffer = s.buffer.slice(0, s.cursor - 1) + s.buffer.slice(s.cursor);
      s.cursor--;
      syncSuggestions(s);
    }
    return { state: s, action: 'none' };
  }

  // Delete: \x1b[3~
  if (keyStr === '\x1b[3~') {
    if (s.cursor < s.buffer.length) {
      s.buffer = s.buffer.slice(0, s.cursor) + s.buffer.slice(s.cursor + 1);
      syncSuggestions(s);
    }
    return { state: s, action: 'none' };
  }

  // Multi-character raw paste
  if (!keyStr.startsWith('\x1b') && (keyStr.includes('\n') || keyStr.includes('\r'))) {
    const normalized = keyStr.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    s.buffer = s.buffer.slice(0, s.cursor) + normalized + s.buffer.slice(s.cursor);
    s.cursor += normalized.length;
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  // Normal typing (printable characters)
  if (!keyStr.startsWith('\x1b') && keyStr.length >= 1) {
    const printable = keyStr.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
    s.buffer = s.buffer.slice(0, s.cursor) + printable + s.buffer.slice(s.cursor);
    s.cursor += printable.length;
    syncSuggestions(s);
    return { state: s, action: 'none' };
  }

  return { state: s, action: 'none' };
}

export interface EditorFrame {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  pageSize: number;
}

// Render control characters as text, never as terminal instructions. Tabs in
// pasted source remain tabs in the submitted buffer but occupy two screen cells.
function displayInput(text: string): string {
  return text.replace(/\t/g, '  ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

function inputWindow(text: string, cursor: number, width: number): { text: string; col: number } {
  const full = displayInput(text);
  const cursorWidth = stringWidth(displayInput(text.slice(0, cursor)));
  const chars = Array.from(full);
  let start = 0;
  let skipped = 0;
  // Reserve a cell for the insertion cursor, including at the right edge.
  while (cursorWidth - skipped > Math.max(0, width - 2) && start < chars.length) {
    skipped += stringWidth(chars[start++]);
  }
  const left = start > 0 ? '…' : '';
  return {
    text: truncate(left + chars.slice(start).join(''), width),
    col: Math.max(0, Math.min(width - 1, stringWidth(left) + cursorWidth - skipped)),
  };
}

function titledRule(title: string, cols: number): string {
  const label = truncate(title, Math.max(0, cols - 6));
  return `${colors.mutedBox}╭─ ${label} ${'─'.repeat(Math.max(0, cols - stringWidth(label) - 5))}╮${colors.reset}`;
}

/** Pure, bounded frame geometry, shared by the real TTY path and regression tests. */
export function formatEditorFrame(state: EditorState, options: EditorPromptOptions = {}): EditorFrame {
  const cols = Math.max(1, Math.floor(options.cols || 80));
  // Leave a row for the terminal's scroll boundary. Very short terminals still
  // get the active input line, with decoration yielding to useful content.
  const height = Math.max(1, Math.floor(options.rows || 24) - 1);
  const lines: string[] = [];
  let cursorRow = 0;
  let cursorCol = 1;
  let pageSize = 8;
  const rule = `${colors.mutedBox}${'─'.repeat(cols)}${colors.reset}`;
  const footer = () => formatPromptFooter({ ...options, cols, pickerOpen: state.autocompleteOpen || !!state.fileMatches?.length });

  if (state.isSearchingHistory) {
    const query = state.historySearchQuery ?? '';
    const matches = state.historySearchMatches ?? [];
    const index = state.historySearchMatchIdx ?? 0;
    const prefix = 'search: ';
    const view = inputWindow(query, query.length, Math.max(1, cols - prefix.length));
    lines.push(truncate(`${colors.butterGold}${prefix}${colors.reset}${view.text}`, cols));
    cursorCol = Math.min(cols, prefix.length + view.col + 1);
    if (height >= 2) lines.push(truncate(`${matches.length ? index + 1 : 0}/${matches.length} ${displayInput(matches[index] ?? 'No history matches')}`, cols));
    if (height >= 3) lines.push(truncate(`${colors.dim}${cols >= 48 ? 'Enter/Tab accept · Ctrl+R next · Esc cancel' : 'Enter accept · Esc cancel'}${colors.reset}`, cols));
  } else if (state.buffer.includes('\n')) {
    const coords = getBuffer2DCoords(state.buffer, state.cursor);
    if (state.fileMatches?.length) {
      const picker = formatSuggestionPicker({
        cols,
        maxRows: Math.min(6, Math.max(0, height - 2)),
        title: 'Files',
        selectedIndex: state.selectedFileIdx ?? 0,
        items: state.fileMatches.map((file) => ({
          label: '@' + file.path, description: file.isDir ? 'directory' : 'file', category: 'Files',
        })),
      });
      lines.push(...picker.lines);
      pageSize = picker.pageSize;
    }
    const promptHeight = height - lines.length;
    const framed = promptHeight >= 5 && cols >= 12;
    const hasFooter = promptHeight >= 4;
    const visible = Math.max(1, promptHeight - (framed ? 2 : 0) - (hasFooter ? 1 : 0));
    const window = listWindow(coords.lines, visible, coords.lineIdx);
    const digits = coords.lines.length.toString().length;
    if (framed) lines.push(titledRule(`Prompt · ${window.start + 1}–${window.end}/${coords.lines.length} lines`, cols));
    window.items.forEach((line, index) => {
      const actualIndex = window.start + index;
      const active = actualIndex === coords.lineIdx;
      const prefix = `${String(actualIndex + 1).padStart(digits)} ${active ? '❯' : ' '} `;
      const innerWidth = cols - (framed ? 4 : 0);
      const view = inputWindow(line, active ? coords.colIdx : 0, Math.max(1, innerWidth - stringWidth(prefix)));
      const content = `${colors.dim}${prefix}${colors.reset}${view.text}`;
      if (active) {
        cursorRow = lines.length;
        cursorCol = Math.min(cols, (framed ? 2 : 0) + stringWidth(prefix) + view.col + 1);
      }
      lines.push(framed ? `${colors.mutedBox}│${colors.reset} ${fit(content, innerWidth)} ${colors.mutedBox}│${colors.reset}` : truncate(content, cols));
    });
    if (framed) lines.push(`${colors.mutedBox}╰${'─'.repeat(cols - 2)}╯${colors.reset}`);
    if (hasFooter) lines.push(footer());
  } else {
    const hasFooter = height >= 3;
    const pickerOpen = state.autocompleteOpen || !!state.fileMatches?.length;
    // Decorative rules must not steal rows from a short picker viewport.
    const hasRules = height >= (pickerOpen ? 14 : 8);
    const baseHeight = 1 + (hasFooter ? 1 : 0) + (hasRules ? 2 : 0);
    const extraRows = Math.max(0, height - baseHeight);
    const exact = SLASH_COMMANDS.some((command) => command.command === state.buffer.toLowerCase());
    if (state.autocompleteOpen || state.fileMatches?.length) {
      const isFiles = !!state.fileMatches?.length;
      const picker = formatSuggestionPicker({
        cols,
        maxRows: Math.min(10, extraRows),
        title: isFiles ? 'Files' : 'Commands',
        selectedIndex: isFiles ? (state.selectedFileIdx ?? 0) : state.selectedAutocompleteIdx,
        enterSubmits: !isFiles && exact,
        items: isFiles ? state.fileMatches!.map((file) => ({
          label: '@' + file.path,
          description: file.isDir ? 'directory' : 'file',
          category: 'Files',
        })) : state.autocompleteMatches.map((command) => ({
          label: command.command, description: command.description,
          usage: command.argsHint, category: command.category,
        })),
      });
      lines.push(...picker.lines);
      pageSize = picker.pageSize;
    } else if (extraRows > 0 && /^\/\S+\s/.test(state.buffer)) {
      const token = state.buffer.split(/\s/, 1)[0].toLowerCase();
      const command = SLASH_COMMANDS.find((item) => item.command === token);
      if (command) {
        const usage = `Usage: ${command.command}${command.argsHint ? ` ${command.argsHint}` : ''}`;
        const detail = cols >= 80 ? ` · ${command.category} · ${command.description}` : '';
        lines.push(truncate(`${colors.dim}${usage}${detail}${colors.reset}`, cols));
      }
    }
    if (hasRules) lines.push(rule);
    cursorRow = lines.length;
    const prefix = `${colors.butterGold}${colors.bold}>${colors.reset} `;
    const textWidth = Math.max(1, cols - 2);
    const view = inputWindow(state.buffer, state.cursor, textWidth);
    cursorCol = Math.min(cols, 3 + view.col);
    let content = view.text;
    if (!state.buffer) {
      const hint = cols >= 40 ? 'Type a prompt or / for commands' : 'Message or /';
      content = `${colors.darkGray}${truncate(hint, textWidth)}${colors.reset}`;
    } else if (state.autocompleteOpen && state.cursor === state.buffer.length && isCommandQuery(state.buffer)) {
      const selected = state.autocompleteMatches[state.selectedAutocompleteIdx]?.command;
      if (selected?.startsWith(state.buffer) && view.text === state.buffer) {
        content += `${colors.dim}${truncate(selected.slice(state.buffer.length), Math.max(0, textWidth - stringWidth(content)))}${colors.reset}`;
      }
    }
    lines.push(truncate(`${prefix}${content}`, cols));
    if (hasRules) lines.push(rule);
    if (hasFooter) lines.push(footer());
  }
  return { lines, cursorRow, cursorCol, pageSize };
}

/** Erase, frame, and final cursor motion belong to the same stdout write. */
export function formatEditorRepaint(frame: EditorFrame, previous?: EditorFrame): string {
  const erase = previous ? `${previous.cursorRow > 0 ? `\x1b[${previous.cursorRow}A` : ''}\r\x1b[J` : '\r';
  const up = frame.lines.length - 1 - frame.cursorRow;
  return erase + frame.lines.join('\r\n') + (up > 0 ? `\x1b[${up}A` : '') + `\x1b[${frame.cursorCol}G`;
}

export class BeurreEditor {
  private history: string[] = [];

  constructor(initialHistory: string[] = []) {
    this.history = [...initialHistory];
  }

  getHistory(): string[] {
    return this.history;
  }

  addHistory(entry: string): void {
    const trimmed = entry.trim();
    if (!trimmed) return;
    if (this.history.length === 0 || this.history[this.history.length - 1] !== trimmed) {
      this.history.push(trimmed);
    }
  }

  async readPrompt(options: EditorPromptOptions = {}): Promise<string> {
    const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!isTTY) {
      return this.readPromptFallback(options.promptText ?? '> ');
    }

    return new Promise<string>((resolve) => {
      let state = createInitialEditorState(options.initialValue ?? '', this.history.length);
      let currentEffort = options.effort || 'high';
      let lastFrame: EditorFrame | undefined;
      let settled = false;
      const decoder = new TerminalInputDecoder();
      let inputTimer: ReturnType<typeof setTimeout> | undefined;

      const stdin = process.stdin;
      const stdout = process.stdout;

      const wasRaw = stdin.isRaw;
      stdin.setRawMode(true);
      stdin.resume();

      // Enable bracketed paste mode
      stdout.write('\x1b[?2004h');

      const onResize = () => {
        render();
      };
      if (stdout.on) {
        stdout.on('resize', onResize);
      }

      const cleanup = () => {
        settled = true;
        clearTimeout(inputTimer);
        if (stdout.removeListener) {
          stdout.removeListener('resize', onResize);
        }
        stdout.write('\x1b[?2004l');
        stdin.removeListener('data', onData);
        if (!wasRaw) {
          stdin.setRawMode(false);
        }
      };

      const clearBox = () => {
        if (lastFrame) {
          stdout.write(`${lastFrame.cursorRow > 0 ? `\x1b[${lastFrame.cursorRow}A` : ''}\r\x1b[J`);
          lastFrame = undefined;
        }
      };

      const frameOptions = (): EditorPromptOptions => ({
        ...options,
        cols: options.cols || stdout.columns || 80,
        rows: options.rows || stdout.rows || 24,
        effort: currentEffort,
      });

      const render = () => {
        if (settled) return;
        const frame = formatEditorFrame(state, frameOptions());
        state.autocompletePageSize = frame.pageSize;
        stdout.write(formatEditorRepaint(frame, lastFrame));
        lastFrame = frame;
      };

      render();

      const applyEvents = (events: TerminalInputEvent[]) => {
        if (settled || events.length === 0) return;
        for (const event of events) {
          if (event.type === 'paste') {
            state = insertEditorPaste(state, event.value);
            continue;
          }
          if (event.value === '\x1b[5~' || event.value === '\x1b[6~') {
            // Text and a page key can arrive together, before the next render.
            state.autocompletePageSize = formatEditorFrame(state, frameOptions()).pageSize;
          }
          const res = handleKeyStroke(state, event.value, this.history);
          state = res.state;
          if (res.action === 'clear_screen') {
            stdout.write('\x1b[2J\x1b[H' + banner(BEURRE_VERSION, options.model || 'glm-5-3-flash', process.cwd(), currentEffort) + '\r\n\r\n');
            lastFrame = undefined;
          } else if (res.action === 'effort_cycle') {
            const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
            const curIdx = efforts.indexOf(currentEffort.toLowerCase());
            currentEffort = efforts[(curIdx + 1) % efforts.length];
            options.onCycleEffort?.(currentEffort);
          } else if (res.action === 'submit') {
            cleanup();
            clearBox();
            this.addHistory(res.submittedValue ?? state.buffer);
            resolve(res.submittedValue ?? state.buffer);
            return;
          } else if (res.action === 'exit' || res.action === 'abort') {
            cleanup();
            clearBox();
            options.onAbort?.();
            resolve('/exit');
            return;
          }
        }
        render();
      };

      const onData = (chunk: Buffer) => {
        clearTimeout(inputTimer);
        applyEvents(decoder.feed(chunk));
        if (!settled && decoder.needsFlush) {
          inputTimer = setTimeout(() => applyEvents(decoder.flush()), 30);
        }
      };

      stdin.on('data', onData);
    });
  }

  private readPromptFallback(promptText: string): Promise<string> {
    return new Promise((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      rl.question(promptText, (ans) => {
        rl.close();
        const trimmed = ans.trim();
        this.addHistory(trimmed);
        resolve(trimmed);
      });
    });
  }
}
