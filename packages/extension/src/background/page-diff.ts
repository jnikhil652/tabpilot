/** What changed between two `read_page` trees, for `read_page --since last`. */

const MAX_CELLS = 4_000_000;

/**
 * Changed lines, marked `+` and `-`, each group after the line it follows.
 * Undefined when the pages are too different for a diff to help.
 */
export function diffLines(before: string, after: string): string | undefined {
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail += 1;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const width = y.length + 1;
  if ((x.length + 1) * width > MAX_CELLS) return undefined;

  // Longest common subsequence, filled from the end.
  const common = new Uint32Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i -= 1)
    for (let j = y.length - 1; j >= 0; j -= 1)
      common[i * width + j] =
        x[i] === y[j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);

  const out: string[] = [];
  let last = head > 0 ? b[head - 1] : undefined;
  let open = false;
  const emit = (mark: '+' | '-', line: string): void => {
    if (!open && last !== undefined) out.push(`  ${last}`);
    open = true;
    out.push(`${mark} ${line}`);
  };
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      last = y[j];
      open = false;
      i += 1;
      j += 1;
    } else if (
      i < x.length &&
      (j === y.length || common[(i + 1) * width + j]! >= common[i * width + j + 1]!)
    ) {
      emit('-', x[i]!);
      i += 1;
    } else {
      emit('+', y[j]!);
      j += 1;
    }
  }
  return out.join('\n');
}
