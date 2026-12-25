/** One line of a file's diff. `number` is its line in the new file, or in the old one for a removed line. */
export type DiffLine = { kind: 'added' | 'removed' | 'same'; number: number; text: string } | { kind: 'hunk'; text: string } | { kind: 'note'; text: string };

/** The lines of one file's unified diff; git's headers before the first hunk are left out. */
export function diffLines(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let before = 0, after = 0;
  // Lines the current hunk still owes: only within them does a sign mean what it says, so a removed "-- a" is no header.
  let olds = 0, news = 0;
  const rows = diff.split('\n');
  if (rows.at(-1) === '') rows.pop();
  for (const row of rows) {
    const sign = row[0];
    if (olds > 0 || news > 0) {
      const text = row.slice(1);
      if (sign === '+') { lines.push({ kind: 'added', number: after++, text }); news--; }
      else if (sign === '-') { lines.push({ kind: 'removed', number: before++, text }); olds--; }
      else if (sign === '\\') lines.push({ kind: 'note', text: row.slice(2) });
      else { lines.push({ kind: 'same', number: after++, text }); before++; olds--; news--; }
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(row);
    if (hunk) {
      before = Number(hunk[1]); olds = Number(hunk[2] ?? 1); after = Number(hunk[3]); news = Number(hunk[4] ?? 1);
      lines.push({ kind: 'hunk', text: hunk[5]! });
    } else if (sign === '\\' && lines.length) lines.push({ kind: 'note', text: row.slice(2) });
  }
  return lines;
}

/** Control characters in a file name (a new line, a tab) written out, as git writes them. */
export const shownPath = (path: string): string => path.replace(/[\u0000-\u001f\u007f]/g, character => character === '\u007f' ? '\\u007f' : JSON.stringify(character).slice(1, -1));
