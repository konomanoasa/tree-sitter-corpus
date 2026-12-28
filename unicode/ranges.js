export function mergeRanges(ranges) {
  const merged = [];
  for (const [lo, hi] of ranges.toSorted(([a], [b]) => a - b)) {
    const last = merged.at(-1);
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  return merged;
}

export function characterClass(ranges) {
  const codePointEscape = (point) => `\\u{${point.toString(16)}}`;
  const body = ranges.map(([first, last]) =>
    first === last
      ? codePointEscape(first)
      : `${codePointEscape(first)}-${codePointEscape(last)}`,
  );
  return `[${body.join("")}]`;
}

export function withoutCharacter(ranges, character) {
  const point = character.codePointAt(0);
  return ranges.flatMap(([lo, hi]) => {
    if (point < lo || point > hi) return [[lo, hi]];
    const parts = [];
    if (lo < point) parts.push([lo, point - 1]);
    if (point < hi) parts.push([point + 1, hi]);
    return parts;
  });
}

export function rangeRows(ranges) {
  return ranges.map(
    ([lo, hi]) => `  {0x${lo.toString(16)}, 0x${hi.toString(16)}},`,
  );
}
