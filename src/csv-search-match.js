// CSV source ranges include enclosing quotes and doubled quotes. The table displays
// only the decoded value, so either half of a doubled quote marks its one glyph.
export function csvSearchTextRange(raw, cell, match) {
  if (!cell) return null;
  const valueFrom = cell.from + Number(cell.quoted);
  const valueTo = cell.to - Number(cell.quoted);
  const from = Math.max(match.from, valueFrom);
  const to = Math.min(match.to, valueTo);
  if (from >= to) return null;
  if (!cell.quoted) return { from: from - valueFrom, to: to - valueFrom };

  let start = null;
  let offset = 0;
  for (let index = valueFrom; index < to; offset++) {
    index += raw[index] === '"' ? 2 : 1;
    if (index > from && start === null) start = offset;
  }
  return { from: start, to: offset };
}
