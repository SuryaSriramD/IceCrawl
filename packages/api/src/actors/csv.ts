const text = (v: unknown): string => (v === null || v === undefined ? '' : Array.isArray(v) ? v.map(text).join('; ') : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Values come from web pages: one that starts like a formula would run when the file is opened in a spreadsheet. Phone numbers (+91...) are left alone. */
const safe = (s: string): string => (/^[=+\-@\t\r]/.test(s) && !/^\+\d+(; \+?\d+)*$/.test(s) ? `'${s}` : s);
const cell = (v: unknown): string => {
  const s = safe(text(v));
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One row per item, one column per field that any item has. Starts with a BOM so that Excel reads it as UTF-8. */
export function toCsv(items: readonly Record<string, unknown>[]): string {
  const columns = [...new Set(items.flatMap((i) => Object.keys(i)))];
  return `\uFEFF${[columns.map(cell), ...items.map((i) => columns.map((c) => cell(i[c])))].map((r) => r.join(',')).join('\r\n')}\r\n`;
}
