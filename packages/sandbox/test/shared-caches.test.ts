import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  dirSizeBytes,
  isWorktreeDirty,
  materializeSharedCaches,
  parseWorktreePorcelain,
  pruneStaleWorktrees,
  scanWorktreesAndDisk,
} from "../src/shared-caches.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CoW shared_caches materialization", () => {
  it("clones via CoW/copy, symlinks read-only caches, skips missing, and blocks traversal", async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-cow-test-"));
    temps.push(root);
    const src = join(root, "source");
    const dst = join(root, "target");
    mkdirSync(join(src, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(src, ".cache"), { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(src, "node_modules", "pkg", "index.js"), "export const x = 1;\n");
    writeFileSync(join(src, ".cache", "state.json"), '{"ok":true}');

    const results = await materializeSharedCaches({
      sourceRoot: src,
      targetRoot: dst,
      caches: [
        { path: "node_modules", strategy: "cow" },
        { path: ".cache", strategy: "symlink", read_only: true },
        { path: "missing_dir", strategy: "cow" },
        { path: "../escape", strategy: "cow" },
      ],
    });

    expect(results[0]?.strategyUsed === "cow" || results[0]?.strategyUsed === "copy").toBe(true);
    expect(readFileSync(join(dst, "node_modules", "pkg", "index.js"), "utf8")).toContain("x = 1");
    expect(results[1]?.strategyUsed).toBe("symlink");
    expect(lstatSync(join(dst, ".cache")).isSymbolicLink()).toBe(true);
    expect(results[2]?.strategyUsed).toBe("skipped");
    expect(results[3]?.strategyUsed).toBe("skipped");
    expect(results[3]?.reason).toContain("unsafe");
  });
});

describe("Worktree disk scanner & safe pruner", () => {
  it("parses git worktree porcelain output", () => {
    const parsed = parseWorktreePorcelain(
      `worktree /repo/main\nHEAD 1111\nbranch refs/heads/main\n\nworktree /repo/wt-1\nHEAD 2222\nbranch refs/heads/feat/a\nprunable gitdir file points to non-existent location\n`,
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.branch).toBe("main");
    expect(parsed[1]?.prunable).toBe(true);
  });

  it("scans real git worktrees, protects active runs and main, and prunes stale ones", async () => {
    // The real path, as git reports worktrees by it (macOS's tmpdir is a symlink into /private).
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sf-wt-test-")));
    temps.push(root);
    const repo = join(root, "repo");
    const wtStale = join(root, "wt-stale");
    const wtActive = join(root, "wt-active");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", "-b", "stale-br", wtStale], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", "-b", "active-br", wtActive], { cwd: repo });

    const active = new Map([[wtActive, "r_active_1"]]);
    const scan = await scanWorktreesAndDisk({
      repoRoot: repo,
      activeRunPaths: active,
      staleAfterMs: 0, // treat any unprotected secondary worktree as stale
    });
    expect(scan.totalWorktrees).toBe(3);
    expect(scan.staleWorktrees).toBe(1);

    const dry = await pruneStaleWorktrees({
      repoRoot: repo,
      activeRunPaths: active,
      staleAfterMs: 0,
      dryRun: true,
    });
    expect(dry.pruned).toEqual([wtStale]);
    expect(existsSync(wtStale)).toBe(true);

    const real = await pruneStaleWorktrees({
      repoRoot: repo,
      activeRunPaths: active,
      staleAfterMs: 0,
      dryRun: false,
    });
    expect(real.pruned).toEqual([wtStale]);
    expect(existsSync(wtStale)).toBe(false);
    expect(existsSync(wtActive)).toBe(true);
  });
  it("matches active runs and requested paths named through a symlink, as git reports real paths", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sf-wt-link-")));
    temps.push(root);
    const real = join(root, "real");
    // A second spelling of `real`, as `/var/...` is of `/private/var/...` on macOS.
    const link = join(root, "link");
    mkdirSync(join(real, "repo"), { recursive: true });
    symlinkSync(real, link);
    const repo = join(link, "repo");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", "-b", "stale-br", join(link, "wt-stale")], {
      cwd: repo,
    });
    execFileSync("git", ["worktree", "add", "-q", "-b", "active-br", join(link, "wt-active")], {
      cwd: repo,
    });
    const active = new Map([[join(link, "wt-active"), "r_active_1"]]);

    const scan = await scanWorktreesAndDisk({
      repoRoot: repo,
      activeRunPaths: active,
      staleAfterMs: 0,
    });
    expect(scan.totalWorktrees).toBe(3);
    expect(scan.staleWorktrees).toBe(1);
    expect(scan.worktrees.filter((w) => w.main)).toHaveLength(1);
    expect(scan.worktrees.find((w) => w.activeRunId === "r_active_1")?.stale).toBe(false);

    const result = await pruneStaleWorktrees({
      repoRoot: repo,
      activeRunPaths: active,
      staleAfterMs: 0,
      targetPaths: [join(link, "wt-stale"), join(link, "wt-active")],
    });
    expect(result.pruned).toEqual([join(real, "wt-stale")]);
    expect(result.skipped).toEqual([
      { path: join(real, "wt-active"), reason: "bound to active run r_active_1" },
    ]);
    expect(existsSync(join(real, "wt-stale"))).toBe(false);
    expect(existsSync(join(real, "wt-active"))).toBe(true);
  });
});

describe("dirSizeBytes", () => {
  it("sums file sizes and bounds traversal by entries, directories included", () => {
    const root = mkdtempSync(join(tmpdir(), "sf-dirsize-test-"));
    temps.push(root);
    mkdirSync(join(root, "aaaa-file"), { recursive: true });
    writeFileSync(join(root, "aaaa-file", "data.bin"), Buffer.alloc(100));
    for (let i = 0; i < 50; i++) {
      mkdirSync(join(root, `b${String(i).padStart(2, "0")}`), { recursive: true });
    }
    expect(dirSizeBytes(root)).toBe(100);
    // The bound counts every visited entry: with maxEntries=10 the walk must
    // stop inside the empty directories instead of scanning all of them to
    // reach the file. Counting files only would walk the whole tree.
    expect(dirSizeBytes(root, 10)).toBe(0);
    expect(dirSizeBytes(join(root, "missing"))).toBe(0);
  });

  it("counts entries whose lstat fails toward the traversal bound", () => {
    // Root reads through permissions, and Windows ignores POSIX modes, so
    // the failing-lstat setup below only holds for an ordinary Unix user.
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const root = mkdtempSync(join(tmpdir(), "sf-dirsize-locked-"));
    temps.push(root);
    const locked: string[] = [];
    try {
      // 40 subtrees, each with one 100-byte file and a read-only (0444)
      // directory holding 20 children: readdirSync on it succeeds, but
      // lstatSync on each child throws EACCES (no execute permission).
      for (let i = 0; i < 40; i++) {
        const sub = join(root, `sub${String(i).padStart(2, "0")}`);
        mkdirSync(join(sub, "a-file"), { recursive: true });
        writeFileSync(join(sub, "a-file", "data.bin"), Buffer.alloc(100));
        const dir = join(sub, "z-locked");
        mkdirSync(dir);
        for (let j = 0; j < 20; j++) writeFileSync(join(dir, `child${j}`), "");
        chmodSync(dir, 0o444);
        locked.push(dir);
      }
      expect(dirSizeBytes(root)).toBe(4000);
      // Every lstat attempt must consume budget. Counting only successful
      // lstats, the 800 failing children are free and the bounded walk
      // still reaches every file (4000). Counting failures, a 200-entry
      // budget is spent after a few subtrees, whatever order readdir
      // returns entries in, so only a fraction of the files is reached.
      expect(dirSizeBytes(root, 200)).toBeLessThanOrEqual(1000);
    } finally {
      for (const dir of locked) chmodSync(dir, 0o755);
    }
  });
});

describe("Dirty-worktree prune protection", () => {
  function repoWithWorktrees(...names: string[]) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sf-wt-dirty-")));
    temps.push(root);
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(repo, "README.md"), "hello\n");
    writeFileSync(join(repo, ".gitignore"), "ignored/\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const paths = names.map((name) => {
      git("worktree", "add", "-q", "-b", name, join(root, name));
      return join(root, name);
    });
    return { repo, paths, git };
  }
  // A minute ahead: a directory written this millisecond has a later, fractional mtime.
  const stale = { staleAfterMs: 0, now: Date.now() + 60_000 };
  const reason = "worktree has uncommitted changes";

  it("prunes a clean stale worktree and skips modified, staged and untracked ones", async () => {
    const { repo, paths } = repoWithWorktrees("clean", "modified", "staged", "untracked");
    const [clean, modified, staged, untracked] = paths as [string, string, string, string];
    mkdirSync(join(clean, "ignored"));
    writeFileSync(join(clean, "ignored", "cache.bin"), "x");
    writeFileSync(join(modified, "README.md"), "edited\n");
    writeFileSync(join(staged, "staged.txt"), "new\n");
    execFileSync("git", ["add", "staged.txt"], { cwd: staged });
    writeFileSync(join(untracked, "notes.txt"), "keep me\n");

    const skipped = [modified, staged, untracked].map((path) => ({ path, reason }));
    for (const dryRun of [true, false]) {
      const result = await pruneStaleWorktrees({ repoRoot: repo, ...stale, dryRun });
      expect(result.pruned).toEqual([clean]);
      expect(result.skipped).toEqual(skipped);
      expect(existsSync(clean)).toBe(dryRun);
    }
    expect(readFileSync(join(untracked, "notes.txt"), "utf8")).toBe("keep me\n");
  });

  it("skips a dirty worktree named explicitly, and prunes it only with includeDirty", async () => {
    const { repo, paths } = repoWithWorktrees("dirty");
    const [dirty] = paths as [string];
    writeFileSync(join(dirty, "notes.txt"), "draft\n");

    const refused = await pruneStaleWorktrees({ repoRoot: repo, targetPaths: [dirty] });
    expect(refused).toMatchObject({ pruned: [], skipped: [{ path: dirty, reason }] });
    expect(existsSync(dirty)).toBe(true);

    const forced = await pruneStaleWorktrees({
      repoRoot: repo,
      targetPaths: [dirty],
      includeDirty: true,
    });
    expect(forced).toMatchObject({ pruned: [dirty], skipped: [] });
    expect(existsSync(dirty)).toBe(false);
  });

  it("sees untracked files even when Git is configured to hide them", async () => {
    const { repo, paths, git } = repoWithWorktrees("hidden");
    const [hidden] = paths as [string];
    git("config", "status.showUntrackedFiles", "no");
    expect(await isWorktreeDirty(hidden)).toBe(false);
    writeFileSync(join(hidden, "notes.txt"), "draft\n");
    expect(await isWorktreeDirty(hidden)).toBe(true);
    const result = await pruneStaleWorktrees({ repoRoot: repo, ...stale });
    expect(result.skipped).toEqual([{ path: hidden, reason }]);
  });

  it("fails closed when the status check fails, and still clears a missing worktree", async () => {
    const { repo, paths } = repoWithWorktrees("broken", "missing");
    const [broken, missing] = paths as [string, string];
    rmSync(join(broken, ".git"));
    rmSync(missing, { recursive: true });
    expect(
      await isWorktreeDirty(broken).then(
        () => "resolved",
        () => "rejected",
      ),
    ).toBe("rejected");

    const result = await pruneStaleWorktrees({ repoRoot: repo, ...stale });
    expect(result.pruned).toEqual([missing]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.path).toBe(broken);
    expect(result.skipped[0]?.reason).toContain("could not check for uncommitted changes");
    expect(existsSync(join(broken, "README.md"))).toBe(true);
  });
});
