import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { firstMatch, parseGlob, parseGlobs } from "../src/index.ts";

function matches(pattern: string, path: string): boolean {
  const parsed = parseGlob(pattern);
  if (!parsed.ok) throw new Error(`${pattern}: ${parsed.error}`);
  return parsed.glob.matches(path);
}

describe("globs", () => {
  const cases: Array<[pattern: string, yes: string[], no: string[]]> = [
    // A directory pattern covers everything inside it.
    [
      ".factory/**",
      [".factory/gates/x.yaml", ".factory/factory.yaml"],
      [".factory", ".factoryx/a", "a/.factory/b"],
    ],
    [".factory", [".factory", ".factory/gates/x.yaml"], [".factoryx/a", "a/.factory"]],
    ["auth/", ["auth/login.ts", "auth/a/b/c.ts"], ["src/auth/login.ts", "authx/login.ts"]],
    // Anchored at the repository root unless the pattern starts with **.
    [
      "**/auth/**",
      ["auth/login.ts", "src/auth/login.ts", "a/b/auth/c/d.ts"],
      ["src/authn/login.ts", "src/auth"],
    ],
    ["**/*.tf", ["main.tf", "infra/prod/main.tf"], ["main.tf.bak", "infra/tf"]],
    ["*.md", ["README.md"], ["docs/README.md", "README.mdx"]],
    ["src/*.ts", ["src/a.ts"], ["src/a/b.ts", "src/a.tsx", "lib/a.ts"]],
    ["src/**/*.test.ts", ["src/a.test.ts", "src/x/y/a.test.ts"], ["src/a.ts", "test/a.test.ts"]],
    ["a/**/b", ["a/b", "a/x/b", "a/x/y/b", "a/x/b/c"], ["a/xb", "b"]],
    // * stays inside one segment, and matches dotfiles.
    ["config/*", ["config/.env", "config/app.yaml", "config/dir/file"], ["config"]],
    ["*", ["a", ".env", "dir/file"], []],
    ["**", ["a", "a/b/c"], []],
    ["file?.txt", ["file1.txt", "fileé.txt"], ["file.txt", "file12.txt", "file/.txt"]],
    ["v[0-9].txt", ["v1.txt"], ["va.txt", "v10.txt"]],
    ["v[!0-9].txt", ["va.txt"], ["v1.txt"]],
    ["[]x].txt", ["].txt", "x.txt"], ["a.txt"]],
    // An escaped character can end a range: the escape, not the backslash, is the endpoint.
    ["[a-\\-]", ["A", "-", "0", "a"], ["~"]],
    ["[a-\\]]", ["]", "^", "a"], ["A", "a]"]],
    ["[a-\\\\]", ["\\", "^", "a"], ["A"]],
    ["[!a-\\-]", ["~"], ["A", "-"]],
    // A "-" right before the closing bracket is a literal member, escaped or not.
    ["[a-]", ["a", "-"], ["b"]],
    // Escaping the only "]" leaves the class unterminated, so the "[" is literal.
    ["[a-\\]", ["[a-]"], ["a", "^"]],
    ["{auth,billing}/**", ["auth/a.ts", "billing/b.ts"], ["infra/a.ts"]],
    ["src/{a,b/{c,d}}.ts", ["src/a.ts", "src/b/c.ts", "src/b/d.ts"], ["src/b.ts", "src/c.ts"]],
    ["{single}/x", ["{single}/x"], ["single/x"]],
    ["lit\\*eral", ["lit*eral"], ["literal", "litXeral"]],
    ["a[b", ["a[b"], ["ab"]],
    ["./src//a.ts", ["src/a.ts"], ["src/b.ts"]],
    ["/Dockerfile", ["Dockerfile"], ["docker/Dockerfile", "dockerfile"]],
    // Paths are normalized the same way.
    ["src/a.ts", ["./src/a.ts", "/src/a.ts", "src//a.ts"], ["src/A.ts"]],
  ];
  for (const [pattern, yes, no] of cases) {
    it(`${pattern}`, () => {
      for (const path of yes)
        expect([pattern, path, matches(pattern, path)]).toEqual([pattern, path, true]);
      for (const path of no)
        expect([pattern, path, matches(pattern, path)]).toEqual([pattern, path, false]);
    });
  }

  it("rejects patterns it can't read", () => {
    expect(parseGlob("")).toEqual({ ok: false, error: "the pattern is empty" });
    expect(parseGlob("/")).toEqual({ ok: false, error: "the pattern is empty" });
    expect(parseGlob("has space/**").ok).toBe(false);
    expect(parseGlob("x".repeat(2_000)).ok).toBe(false);
    expect(parseGlob("{a,b}".repeat(10)).ok).toBe(false);
    expect(parseGlob("{a,b}".repeat(6)).ok).toBe(true);
  });

  it("parseGlobs keeps the good ones and lists the bad ones; firstMatch finds the pattern", () => {
    const { globs, invalid } = parseGlobs(["auth/**", "bad one", "billing/**"]);
    expect(globs.map((g) => g.pattern)).toEqual(["auth/**", "billing/**"]);
    expect(invalid).toEqual([
      { pattern: "bad one", error: "a path glob can't contain whitespace" },
    ]);
    expect(firstMatch(globs, "billing/invoice.ts")?.pattern).toBe("billing/**");
    expect(firstMatch(globs, "src/index.ts")).toBeUndefined();
  });

  it("never matches the empty path", () => {
    for (const pattern of ["**", "*", "a", "**/a"]) expect(matches(pattern, "")).toBe(false);
  });

  const segment = fc.stringMatching(/^[a-z0-9._-]{1,6}$/).filter((s) => s !== "." && s !== "..");
  const path = fc.array(segment, { minLength: 1, maxLength: 5 }).map((parts) => parts.join("/"));

  it("a literal path matches itself and everything under it, and nothing beside it", () => {
    fc.assert(
      fc.property(path, segment, (p, extra) => {
        expect(matches(p, p)).toBe(true);
        expect(matches(p, `${p}/${extra}`)).toBe(true);
        expect(matches(`${p}/${extra}`, p)).toBe(false);
        expect(matches(p, `${p}${extra}x`)).toBe(false);
      }),
    );
  });

  it("dir/** matches exactly the paths under dir", () => {
    fc.assert(
      fc.property(path, path, (dir, other) => {
        expect(matches(`${dir}/**`, `${dir}/${other}`)).toBe(true);
        expect(matches(`${dir}/**`, other)).toBe(other.startsWith(`${dir}/`));
      }),
    );
  });

  it("**/name matches name at any depth", () => {
    fc.assert(
      fc.property(fc.array(segment, { maxLength: 4 }), segment, (dirs, leaf) => {
        expect(matches(`**/${leaf}`, [...dirs, leaf].join("/"))).toBe(true);
      }),
    );
  });

  it("agrees with a regular expression on * and ? within one segment", () => {
    const piece = fc.constantFrom("a", "b", "*", "?");
    fc.assert(
      fc.property(
        fc.array(piece, { minLength: 1, maxLength: 8 }),
        fc.stringMatching(/^[ab]{0,8}$/),
        (pieces, text) => {
          const pattern = pieces.join("");
          const regex = new RegExp(
            `^${pieces.map((p) => (p === "*" ? "[^/]*" : p === "?" ? "[^/]" : p)).join("")}$`,
          );
          // An empty segment is no path at all.
          expect(matches(pattern, text)).toBe(text !== "" && regex.test(text));
        },
      ),
    );
  });

  it("stays fast on a pattern built to make a backtracking matcher crawl", () => {
    const pattern = `${"*a".repeat(40)}*b`;
    const started = performance.now();
    expect(matches(pattern, "a".repeat(900))).toBe(false);
    expect(matches(`${"**/".repeat(1)}${"*/".repeat(30)}x`, `${"a/".repeat(60)}y`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("never throws, whatever the pattern and path", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), (pattern, p) => {
        const parsed = parseGlob(pattern);
        if (parsed.ok) expect(typeof parsed.glob.matches(p)).toBe("boolean");
      }),
    );
  });
});
