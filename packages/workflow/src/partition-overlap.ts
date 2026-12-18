/**
 * Whether two path globs can claim one path (P2-R3a H7): a partitioned fanout gives each path
 * to one partition, so the compiler refuses two partitions whose globs could both match a path.
 *
 * The answer is "may overlap" unless the globs provably can't match a common path. Anything this
 * can't parse, or decide, counts as overlapping: ambiguity fails closed. It reads the syntax
 * `@agentrail/gates` matches paths with (`packages/gates/src/glob.ts`), and decides by that
 * matcher's rules:
 *
 * - `{a,b}` expands to alternatives (at most 64), each split into `/` segments, with `.` and
 *   empty segments dropped and `**` + `/` + `**` read as one `**`;
 * - a segment is `**` (any number of segments), or characters, `?`, `*` (any run inside the
 *   segment), classes (`[a-z]`, `[!abc]`) and `\`-escapes, which match exactly one segment;
 * - a pattern matches a path when it matches the path or one of its parent directories, and a
 *   trailing `**` needs a segment under its directory.
 *
 * So two globs overlap when some path has a prefix the first matches and a prefix the second
 * matches. The check walks both patterns' segments together (a product of the two automata), and
 * one segment's characters likewise, so it is exact for the syntax above and bounded by the
 * patterns' lengths. A property test checks it against the matcher itself.
 */

/** A set of characters as code point ranges; `negated`: every character outside them. */
type CharSet = { negated: boolean; ranges: ReadonlyArray<readonly [number, number]> };
type Token = { kind: "star" } | { kind: "set"; set: CharSet };
/** `**` (any number of segments), or the tokens of exactly one segment. */
type Segment = "**" | Token[];

const MAX_PATTERN_LENGTH = 1_024;
const MAX_ALTERNATIVES = 64;
const MAX_CODE_POINT = 0x10ffff;
const ANY: CharSet = { negated: true, ranges: [] };
const STAR: Token = { kind: "star" };

function expandBraces(pattern: string): string[] | undefined {
  let depth = 0;
  let open = -1;
  const commas: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
    } else if (char === "[") {
      const close = pattern.indexOf("]", i + 2);
      if (close !== -1) i = close;
    } else if (char === "{") {
      if (depth === 0) open = i;
      depth++;
    } else if (char === "," && depth === 1) {
      commas.push(i);
    } else if (char === "}" && depth > 0) {
      depth--;
      if (depth === 0) {
        if (commas.length === 0) {
          open = -1;
          continue;
        }
        const head = pattern.slice(0, open);
        const tail = pattern.slice(i + 1);
        const bounds = [open, ...commas, i];
        const out: string[] = [];
        for (let b = 0; b < bounds.length - 1; b++) {
          const option = pattern.slice((bounds[b] as number) + 1, bounds[b + 1]);
          const expanded = expandBraces(`${head}${option}${tail}`);
          if (!expanded) return undefined;
          out.push(...expanded);
          if (out.length > MAX_ALTERNATIVES) return undefined;
        }
        return out;
      }
    }
  }
  return [pattern];
}

function parseClass(chars: string[], start: number): { set: CharSet; next: number } | undefined {
  let i = start + 1;
  let negated = false;
  if (chars[i] === "!" || chars[i] === "^") {
    negated = true;
    i++;
  }
  const ranges: Array<readonly [number, number]> = [];
  let first = true;
  while (i < chars.length) {
    let char = chars[i] as string;
    if (char === "]" && !first) return { set: { negated, ranges }, next: i + 1 };
    first = false;
    if (char === "\\" && i + 1 < chars.length) {
      i++;
      char = chars[i] as string;
    }
    const low = char.codePointAt(0) as number;
    if (chars[i + 1] === "-" && i + 2 < chars.length && chars[i + 2] !== "]") {
      // The high endpoint may be escaped ("[a-\]]" ends the range at "]"), so resolve
      // "\x" to x instead of taking the backslash itself as the endpoint.
      const escaped = chars[i + 2] === "\\" && i + 3 < chars.length;
      const high = (chars[escaped ? i + 3 : i + 2] as string).codePointAt(0) as number;
      ranges.push([Math.min(low, high), Math.max(low, high)]);
      i += escaped ? 4 : 3;
    } else {
      ranges.push([low, low]);
      i++;
    }
  }
  return undefined;
}

const literal = (char: string): Token => {
  const code = char.codePointAt(0) as number;
  return { kind: "set", set: { negated: false, ranges: [[code, code]] } };
};

function parseSegment(text: string): Segment {
  if (text === "**") return "**";
  const chars = Array.from(text);
  const tokens: Token[] = [];
  for (let i = 0; i < chars.length; ) {
    const char = chars[i] as string;
    if (char === "\\" && i + 1 < chars.length) {
      tokens.push(literal(chars[i + 1] as string));
      i += 2;
    } else if (char === "*") {
      if (tokens.at(-1)?.kind !== "star") tokens.push(STAR);
      i++;
    } else if (char === "?") {
      tokens.push({ kind: "set", set: ANY });
      i++;
    } else if (char === "[") {
      const parsed = parseClass(chars, i);
      if (parsed) {
        tokens.push({ kind: "set", set: parsed.set });
        i = parsed.next;
      } else {
        tokens.push(literal(char));
        i++;
      }
    } else {
      tokens.push(literal(char));
      i++;
    }
  }
  return tokens;
}

/** A glob's alternatives, each as segments; undefined when it isn't a valid glob. */
function parse(pattern: string): Segment[][] | undefined {
  if (pattern.length > MAX_PATTERN_LENGTH || /\s/.test(pattern)) return undefined;
  const alternatives = expandBraces(pattern);
  if (!alternatives) return undefined;
  const out: Segment[][] = [];
  for (const alternative of alternatives) {
    const segments: Segment[] = [];
    for (const text of alternative.split("/")) {
      if (text === "" || text === ".") continue;
      const segment = parseSegment(text);
      if (segment === "**" && segments.at(-1) === "**") continue;
      segments.push(segment);
    }
    if (segments.length === 0) return undefined;
    // A trailing `**` needs one segment under its directory; as a prefix, that is any segment.
    if (segments.at(-1) === "**") segments[segments.length - 1] = [STAR];
    out.push(segments);
  }
  return out;
}

/** Whether the ranges cover every code point. */
function covers(ranges: ReadonlyArray<readonly [number, number]>): boolean {
  let next = 0;
  for (const [low, high] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (low > next) return false;
    next = Math.max(next, high + 1);
  }
  return next > MAX_CODE_POINT;
}

/** Whether some character is in both sets. */
function meet(a: CharSet, b: CharSet): boolean {
  if (a.negated && b.negated) return !covers([...a.ranges, ...b.ranges]);
  if (a.negated || b.negated) {
    const [pos, neg] = a.negated ? [b, a] : [a, b];
    // Some character of a positive range that no negated range takes away.
    return pos.ranges.some(([low, high]) => {
      let next = low;
      for (const [l, h] of [...neg.ranges].sort((x, y) => x[0] - y[0])) {
        if (h < next) continue;
        if (l > next) return true;
        next = h + 1;
        if (next > high) return false;
      }
      return next <= high;
    });
  }
  return a.ranges.some(([al, ah]) => b.ranges.some(([bl, bh]) => al <= bh && bl <= ah));
}

/** Whether two one-segment patterns match a common non-empty segment. */
function segmentsMeet(a: readonly Token[], b: readonly Token[]): boolean {
  // States (i, j, consumed): how far each pattern has matched, and whether a character was read.
  const seen = new Set<number>();
  const stack: [number, number, number][] = [[0, 0, 0]];
  const key = (i: number, j: number, k: number) => (i * (b.length + 1) + j) * 2 + k;
  while (stack.length > 0) {
    const [i, j, k] = stack.pop() as [number, number, number];
    const id = key(i, j, k);
    if (seen.has(id)) continue;
    seen.add(id);
    if (i === a.length && j === b.length && k === 1) return true;
    const ta = a[i];
    const tb = b[j];
    // A star may match nothing.
    if (ta?.kind === "star") stack.push([i + 1, j, k]);
    if (tb?.kind === "star") stack.push([i, j + 1, k]);
    // One character read by both.
    if (ta === undefined || tb === undefined) continue;
    const sa = ta.kind === "star" ? ANY : ta.set;
    const sb = tb.kind === "star" ? ANY : tb.set;
    if (!meet(sa, sb)) continue;
    stack.push([ta.kind === "star" ? i : i + 1, tb.kind === "star" ? j : j + 1, 1]);
  }
  return false;
}

/** Whether some path has a prefix `a` matches and a prefix `b` matches. */
function alternativesMeet(a: readonly Segment[], b: readonly Segment[]): boolean {
  const seen = new Set<number>();
  const stack: [number, number][] = [[0, 0]];
  while (stack.length > 0) {
    const [p, q] = stack.pop() as [number, number];
    const id = p * (b.length + 1) + q;
    if (seen.has(id)) continue;
    seen.add(id);
    // One pattern matched the path so far: the other's rest extends it to a path both claim.
    if (p === a.length || q === b.length) return true;
    const sa = a[p] as Segment;
    const sb = b[q] as Segment;
    if (sa === "**") stack.push([p + 1, q]);
    if (sb === "**") stack.push([p, q + 1]);
    // One segment read by both: `**` stays where it is, a one-segment pattern moves on.
    const both = sa === "**" || sb === "**" || segmentsMeet(sa, sb);
    if (both) stack.push([sa === "**" ? p : p + 1, sb === "**" ? q : q + 1]);
  }
  return false;
}

/**
 * Whether two globs may match one path. False only when no path can be matched by both; an
 * invalid glob may overlap anything.
 */
export function globsMayOverlap(a: string, b: string): boolean {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return true;
  return pa.some((x) => pb.some((y) => alternativesMeet(x, y)));
}
