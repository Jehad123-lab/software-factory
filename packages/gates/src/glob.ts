/**
 * Path globs for the static gates (protected paths, declared scope).
 *
 * Patterns are relative to the repository root and anchored there:
 *
 * - `*` matches any run of characters inside one path segment; `?` matches one character.
 * - `**` as a whole segment matches any number of segments: `a/**` is everything under `a`,
 *   and a leading or middle `**` + `/` also matches no segment at all (`**` + `/x` matches `x`).
 * - `[abc]`, `[a-z]` and `[!abc]` match one character; `{a,b}` matches either alternative.
 * - `\` makes the next character literal.
 * - A pattern that matches a directory matches everything inside it, so `auth` and `auth/`
 *   mean the same as `auth/**`.
 * - Matching is case-sensitive, and `*` matches a leading dot. A gate that protects paths must
 *   not skip dotfiles.
 *
 * Globs can come from a work item's text, which the requester writes. So the matcher never
 * builds a regular expression: it compares segment by segment in time bounded by
 * pattern length × path length, and a pattern can't make it backtrack exponentially.
 */

type Token =
  | { kind: "literal"; char: string }
  | { kind: "one" }
  | { kind: "star" }
  | { kind: "class"; negated: boolean; ranges: ReadonlyArray<readonly [number, number]> };

/** One pattern segment: "**" for any number of path segments, or tokens for exactly one. */
type Segment = "**" | Token[];

export type Glob = {
  /** The pattern as written. */
  readonly pattern: string;
  /** True when the pattern matches the path or one of its parent directories. */
  matches(path: string): boolean;
};

export type GlobParse = { ok: true; glob: Glob } | { ok: false; error: string };

const MAX_PATTERN_LENGTH = 1_024;
const MAX_ALTERNATIVES = 64;

/** Splits a repository path into segments, dropping "./", a leading "/" and empty segments. */
function segmentsOf(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "" && segment !== ".");
}

/** Expands `{a,b}` groups into plain patterns. Undefined when there are too many. */
function expandBraces(pattern: string): string[] | undefined {
  let depth = 0;
  let open = -1;
  const commas: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
    } else if (char === "[") {
      // A class runs to its closing bracket; braces inside it are literal.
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
          // "{a}" has no alternatives: the braces are literal. Look for a later group.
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

function parseClass(chars: string[], start: number): { token: Token; next: number } | undefined {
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
    if (char === "]" && !first) {
      return { token: { kind: "class", negated, ranges }, next: i + 1 };
    }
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
  // No closing bracket: the "[" is a literal character.
  return undefined;
}

function parseSegment(text: string): Segment {
  if (text === "**") return "**";
  const chars = Array.from(text);
  const tokens: Token[] = [];
  for (let i = 0; i < chars.length; ) {
    const char = chars[i] as string;
    if (char === "\\" && i + 1 < chars.length) {
      tokens.push({ kind: "literal", char: chars[i + 1] as string });
      i += 2;
    } else if (char === "*") {
      // Inside a segment "**" is the same as "*".
      if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" });
      i++;
    } else if (char === "?") {
      tokens.push({ kind: "one" });
      i++;
    } else if (char === "[") {
      const parsed = parseClass(chars, i);
      if (parsed) {
        tokens.push(parsed.token);
        i = parsed.next;
      } else {
        tokens.push({ kind: "literal", char });
        i++;
      }
    } else {
      tokens.push({ kind: "literal", char });
      i++;
    }
  }
  return tokens;
}

function matchesOne(token: Token, char: string): boolean {
  switch (token.kind) {
    case "literal":
      return token.char === char;
    case "one":
      return true;
    case "class": {
      const code = char.codePointAt(0) as number;
      const inside = token.ranges.some(([low, high]) => code >= low && code <= high);
      return inside !== token.negated;
    }
    case "star":
      return false;
  }
}

/** Wildcard match inside one segment. Backtracks only to the latest star, so it stays cheap. */
function matchSegment(tokens: readonly Token[], text: string): boolean {
  const chars = Array.from(text);
  let t = 0;
  let c = 0;
  let starToken = -1;
  let starChar = -1;
  while (c < chars.length) {
    const token = tokens[t];
    if (token && token.kind !== "star" && matchesOne(token, chars[c] as string)) {
      t++;
      c++;
    } else if (token?.kind === "star") {
      starToken = t++;
      starChar = c;
    } else if (starToken !== -1) {
      t = starToken + 1;
      c = ++starChar;
    } else {
      return false;
    }
  }
  while (tokens[t]?.kind === "star") t++;
  return t === tokens.length;
}

function matchPath(pattern: readonly Segment[], path: readonly string[]): boolean {
  const width = path.length + 1;
  const memo = new Int8Array((pattern.length + 1) * width);
  const go = (p: number, s: number): boolean => {
    // The whole pattern matched this path or one of its parent directories.
    if (p === pattern.length) return true;
    const at = p * width + s;
    if (memo[at] !== 0) return memo[at] === 1;
    const segment = pattern[p] as Segment;
    let result: boolean;
    if (segment === "**") {
      result =
        p === pattern.length - 1
          ? // A trailing "**" needs something under the directory.
            s < path.length
          : go(p + 1, s) || (s < path.length && go(p, s + 1));
    } else {
      result = s < path.length && matchSegment(segment, path[s] as string) && go(p + 1, s + 1);
    }
    memo[at] = result ? 1 : -1;
    return result;
  };
  return go(0, 0);
}

/** Parses a glob. Fails on an empty pattern, whitespace, or too many `{a,b}` alternatives. */
export function parseGlob(pattern: string): GlobParse {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return { ok: false, error: `the pattern is longer than ${MAX_PATTERN_LENGTH} characters` };
  }
  if (/\s/.test(pattern)) return { ok: false, error: "a path glob can't contain whitespace" };
  const alternatives = expandBraces(pattern);
  if (!alternatives) {
    return { ok: false, error: `more than ${MAX_ALTERNATIVES} {a,b} alternatives` };
  }
  const compiled: Segment[][] = [];
  for (const alternative of alternatives) {
    const segments: Segment[] = [];
    for (const text of segmentsOf(alternative)) {
      const segment = parseSegment(text);
      // "**/**" is the same as "**".
      if (segment === "**" && segments.at(-1) === "**") continue;
      segments.push(segment);
    }
    if (segments.length === 0) return { ok: false, error: "the pattern is empty" };
    compiled.push(segments);
  }
  return {
    ok: true,
    glob: {
      pattern,
      matches(path: string): boolean {
        const segments = segmentsOf(path);
        return compiled.some((alternative) => matchPath(alternative, segments));
      },
    },
  };
}

/** Parses several globs, keeping the valid ones and listing the rest with the reason. */
export function parseGlobs(patterns: readonly string[]): {
  globs: Glob[];
  invalid: Array<{ pattern: string; error: string }>;
} {
  const globs: Glob[] = [];
  const invalid: Array<{ pattern: string; error: string }> = [];
  for (const pattern of patterns) {
    const parsed = parseGlob(pattern);
    if (parsed.ok) globs.push(parsed.glob);
    else invalid.push({ pattern, error: parsed.error });
  }
  return { globs, invalid };
}

/** The first glob that matches the path, if any. */
export function firstMatch(globs: readonly Glob[], path: string): Glob | undefined {
  return globs.find((glob) => glob.matches(path));
}
