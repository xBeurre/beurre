import { colors } from './theme.ts';
import { fit, listWindow, stringWidth, truncate } from './layout.ts';

export interface SuggestionItem {
  label: string;
  description: string;
  category?: string;
  usage?: string;
}

export interface SuggestionPickerOptions {
  items: SuggestionItem[];
  selectedIndex: number;
  cols: number;
  maxRows: number;
  title?: string;
  enterSubmits?: boolean;
}

/** A compact, borderless palette; row budgets include its title and hints. */
export function formatSuggestionPicker(options: SuggestionPickerOptions): { lines: string[]; pageSize: number } {
  const { items } = options;
  const width = Math.max(1, options.cols);
  const height = Math.max(0, options.maxRows);
  if (!height) return { lines: [], pageSize: 1 };
  const dim = (text: string) => `${colors.dim}${text}${colors.reset}`;
  if (!items.length) {
    const lines = ['No commands match', 'Try a name or description', 'Esc close · Enter send'];
    return { lines: lines.slice(0, height).map((line) => truncate(dim(line), width)), pageSize: 1 };
  }

  const pageSize = Math.min(8, Math.max(1, height - (height >= 3 ? 2 : height - 1)));
  const selected = Math.max(0, Math.min(items.length - 1, options.selectedIndex));
  const window = listWindow(items, pageSize, selected);
  const position = `${selected + 1}/${items.length}`;
  const above = window.start;
  const below = items.length - window.end;
  const scroll = `↑${above} ↓${below}`;
  const title = options.title ?? 'Commands';
  const header = width >= 32 ? `${title} · ${position} · ${scroll}` : `${position} · ${scroll}`;

  if (height === 1) {
    const available = Math.max(0, width - stringWidth(position) - 3);
    return {
      lines: [truncate(`❯ ${fit(items[selected].label, available)} ${dim(position)}`, width)],
      pageSize,
    };
  }

  const rowWidth = Math.max(0, width - 2); // persistent selection pointer
  const showDescription = width >= 32;
  const showCategory = width >= 80;
  const categoryWidth = showCategory ? Math.min(12, Math.max(...items.map((item) => stringWidth(item.category ?? '')))) : 0;
  const labels = window.items.map((item) => item.label + (width >= 64 && item.usage ? ` ${item.usage}` : ''));
  const labelWidth = showDescription
    ? Math.min(Math.max(...labels.map(stringWidth)), Math.floor(width * 0.36))
    : rowWidth;
  const descriptionWidth = Math.max(0, rowWidth - labelWidth - 2 - (showCategory ? categoryWidth + 2 : 0));
  const lines = [truncate(dim(header), width)];
  window.items.forEach((item, index) => {
    const active = index === window.selected;
    const color = active ? colors.butterGold : colors.butterCream;
    const pointer = active ? `${colors.butterGold}❯${colors.reset}` : ' ';
    const label = `${active ? colors.bold : ''}${color}${fit(labels[index], labelWidth)}${colors.reset}`;
    const description = showDescription ? `  ${fit(item.description, descriptionWidth)}` : '';
    const category = showCategory ? `  ${dim(fit(item.category ?? '', categoryWidth))}` : '';
    lines.push(truncate(`${pointer} ${label}${description}${category}`, width));
  });
  if (height >= 3) {
    const enter = options.enterSubmits ? 'Enter send' : 'Enter accept';
    const candidates = [
      `↑↓ select · PgUp/PgDn page · Tab accept · ${enter} · Esc close`,
      `↑↓ select · Tab accept · ${enter} · Esc close`,
      options.enterSubmits ? '↑↓ move · Tab accept · Esc close' : '↑↓ move · Tab/↵ accept · Esc close',
      '↑↓ move · Tab accept',
      'Tab accept',
    ];
    lines.push(dim(candidates.find((hint) => stringWidth(hint) <= width) ?? 'Tab'));
  }
  return { lines, pageSize };
}
