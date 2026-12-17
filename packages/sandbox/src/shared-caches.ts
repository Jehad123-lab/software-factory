/**
 * Copy-on-write shared dependency caches (`RunnerSpec.shared_caches`) and local Git worktree
 * resource manager + safe pruner.
 *
 * Uses APFS clone (`cp -cR`) on macOS and reflinks (`cp --reflink=auto -R`) on Linux so parallel
 * worktrees and fanout sandboxes instantiate in seconds without duplicating gigabytes of
 * `node_modules` or build caches. Falls back cleanly to standard recursive copy when CoW is
 * unsupported.
 */
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  PruneResourcesResponse,
  ResourcesResponse,
  SharedCache,
  Timestamp,
  WorktreeResourceView,
} from "@agentrail/contracts";

const execFileAsync = promisify(execFile);

export type CacheExecFn = (
  cmd: string,
  args: readonly string[],
) => Promise<{ ok: boolean; stderr?: string }>;

const defaultExec: CacheExecFn = async (cmd, args) => {
  try {
    await execFileAsync(cmd, [...args], { timeout: 60_000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, stderr: err instanceof Error ? err.message : String(err) };
  }
};

export interface SharedCacheEntryResult {
  path: string;
  strategyRequested: "cow" | "symlink" | "copy";
  strategyUsed: "cow" | "symlink" | "copy" | "skipped";
  reason?: string;
}

/** Rejects absolute paths, traversal (`..`), and NUL bytes. */
export function normalizeCacheRelPath(raw: string): string | null {
  const clean = raw
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "")
    .trim();
  if (!clean || clean.includes("\0") || clean.startsWith("..")) return null;
  const parts = clean.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return clean;
}

/**
 * Materializes declared `shared_caches` from `sourceRoot` into `targetRoot`.
 * Never escapes either root; skips paths absent from `sourceRoot` or already present in `targetRoot`.
 */
export async function materializeSharedCaches(input: {
  sourceRoot: string;
  targetRoot: string;
  caches: readonly SharedCache[];
  platform?: NodeJS.Platform;
  exec?: CacheExecFn;
}): Promise<SharedCacheEntryResult[]> {
  const srcRoot = resolve(input.sourceRoot);
  const dstRoot = resolve(input.targetRoot);
  const platform = input.platform ?? process.platform;
  const exec = input.exec ?? defaultExec;
  const results: SharedCacheEntryResult[] = [];

  const realSrcRoot = existsSync(srcRoot) ? realpathSync(srcRoot) : srcRoot;
  const realDstRoot = existsSync(dstRoot) ? realpathSync(dstRoot) : dstRoot;
  const staysInside = (target: string, realRoot: string): boolean => {
    let probe = target;
    while (!existsSync(probe)) {
      // A dangling symlink fails existsSync; inspect with lstatSync so we never follow it.
      try {
        if (lstatSync(probe).isSymbolicLink()) return false;
      } catch {
        // Path segment genuinely does not exist yet.
      }
      const parent = dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
    try {
      const resolved = realpathSync(probe);
      const rel = relative(realRoot, resolved);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    } catch {
      return false;
    }
  };

  for (const cache of input.caches) {
    const requested = cache.strategy ?? "cow";
    const norm = normalizeCacheRelPath(cache.path);
    if (!norm) {
      results.push({
        path: cache.path,
        strategyRequested: requested,
        strategyUsed: "skipped",
        reason: "unsafe path rejected",
      });
      continue;
    }
    const src = resolve(srcRoot, norm);
    const dst = resolve(dstRoot, norm);
    if (
      relative(srcRoot, src).startsWith("..") ||
      relative(dstRoot, dst).startsWith("..") ||
      !staysInside(src, realSrcRoot) ||
      !staysInside(dst, realDstRoot)
    ) {
      results.push({
        path: norm,
        strategyRequested: requested,
        strategyUsed: "skipped",
        reason: "path escapes root",
      });
      continue;
    }
    if (!existsSync(src)) {
      results.push({
        path: norm,
        strategyRequested: requested,
        strategyUsed: "skipped",
        reason: "source cache does not exist yet",
      });
      continue;
    }
    let dstPresent = existsSync(dst);
    if (!dstPresent) {
      try {
        lstatSync(dst);
        dstPresent = true;
      } catch {
        dstPresent = false;
      }
    }
    if (dstPresent) {
      results.push({
        path: norm,
        strategyRequested: requested,
        strategyUsed: "skipped",
        reason: "target already exists",
      });
      continue;
    }

    mkdirSync(dirname(dst), { recursive: true });

    if (requested === "symlink") {
      symlinkSync(src, dst);
      results.push({ path: norm, strategyRequested: requested, strategyUsed: "symlink" });
      continue;
    }

    if (requested === "cow") {
      const args =
        platform === "darwin"
          ? ["-cR", src, dst]
          : platform === "linux"
            ? ["--reflink=auto", "-R", src, dst]
            : null;
      if (args) {
        const res = await exec("cp", args);
        if (res.ok && existsSync(dst)) {
          results.push({ path: norm, strategyRequested: requested, strategyUsed: "cow" });
          continue;
        }
        // Clean any partial target before falling back to copy.
        if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
      }
    }

    cpSync(src, dst, { recursive: true, force: true });
    results.push({
      path: norm,
      strategyRequested: requested,
      strategyUsed: "copy",
      ...(requested === "cow" ? { reason: "CoW unsupported; fell back to copy" } : {}),
    });
  }

  return results;
}

/** Computes approximate directory size in bytes (bounded traversal, never follows symlinks). */
export function dirSizeBytes(root: string, maxEntries = 20_000): number {
  if (!existsSync(root)) return 0;
  let total = 0;
  let seen = 0;
  const stack = [root];
  while (stack.length > 0 && seen < maxEntries) {
    const cur = stack.pop();
    if (!cur) break;
    // Count the attempt, not just successes: a failed lstat (e.g. EACCES
    // under a read-only directory) still costs a syscall, so it must
    // consume traversal budget or the bound can be bypassed.
    seen++;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      total += st.size;
      continue;
    }
    if (st.isDirectory()) {
      // Budget already full: every child push below would break, so skip
      // reading (and allocating) the directory listing at all.
      if (seen + stack.length >= maxEntries) continue;
      let names: string[];
      try {
        names = readdirSync(cur);
      } catch {
        continue;
      }
      for (const name of names) {
        if (seen + stack.length >= maxEntries) break;
        stack.push(join(cur, name));
      }
    }
  }
  return total;
}

export interface ParsedWorktree {
  path: string;
  head?: string;
  branch?: string;
  prunable: boolean;
  bare: boolean;
}

/**
 * The absolute path with symlinks resolved, so that two spellings of one directory compare equal.
 * Git reports worktrees by their real path: on macOS `/var/folders/...` and `/tmp/...` come back
 * as `/private/var/...` and `/private/tmp/...`. A path that no longer exists keeps its last
 * component under its nearest existing ancestor's real path.
 */
function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(canonicalPath(parent), basename(abs));
  }
}

/** Parses `git worktree list --porcelain` output into structured entries. */
export function parseWorktreePorcelain(output: string): ParsedWorktree[] {
  const blocks = output
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  const out: ParsedWorktree[] = [];
  for (const block of blocks) {
    let wtPath = "";
    let head: string | undefined;
    let branch: string | undefined;
    let prunable = false;
    let bare = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
      else if (line.startsWith("branch ")) {
        branch = line
          .slice("branch ".length)
          .trim()
          .replace(/^refs\/heads\//, "");
      } else if (line.startsWith("prunable")) prunable = true;
      else if (line === "bare") bare = true;
    }
    if (wtPath) {
      out.push({
        path: wtPath,
        ...(head ? { head } : {}),
        ...(branch ? { branch } : {}),
        prunable,
        bare,
      });
    }
  }
  return out;
}

export async function scanWorktreesAndDisk(input: {
  repoRoot: string;
  activeRunPaths?: ReadonlyMap<string, string>;
  sharedCaches?: readonly SharedCache[];
  staleAfterMs?: number;
  now?: number;
}): Promise<ResourcesResponse> {
  const repoRoot = resolve(input.repoRoot);
  const now = input.now ?? Date.now();
  const staleAfterMs = input.staleAfterMs ?? 24 * 60 * 60 * 1000;
  // Callers name active worktrees however they created them; git names them by real path.
  const activeRunIds = new Map<string, string>();
  for (const [path, runId] of input.activeRunPaths ?? [])
    activeRunIds.set(canonicalPath(path), runId);
  const realRoot = canonicalPath(repoRoot);

  let parsed: ParsedWorktree[] = [];
  try {
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoRoot,
      timeout: 15_000,
    });
    parsed = parseWorktreePorcelain(stdout);
  } catch {
    parsed = [{ path: repoRoot, prunable: false, bare: false }];
  }

  const worktrees: WorktreeResourceView[] = parsed.map((wt, idx) => {
    const abs = resolve(wt.path);
    const real = canonicalPath(abs);
    const main = idx === 0 || real === realRoot;
    const exists = existsSync(abs);
    const activeRunId = activeRunIds.get(real);
    let mtimeMs: number | undefined;
    if (exists) {
      try {
        mtimeMs = statSync(abs).mtimeMs;
      } catch {
        mtimeMs = undefined;
      }
    }
    const sizeBytes = exists && !main ? dirSizeBytes(abs, 4_000) : 0;
    const stale =
      !main &&
      activeRunId === undefined &&
      (wt.prunable || !exists || (mtimeMs !== undefined && now - mtimeMs >= staleAfterMs));
    return {
      path: abs,
      ...(wt.branch ? { branch: wt.branch } : {}),
      ...(wt.head ? { head: wt.head } : {}),
      main,
      prunable: wt.prunable || !exists,
      stale,
      ...(activeRunId ? { activeRunId } : {}),
      sizeBytes,
      ...(mtimeMs !== undefined
        ? { lastModifiedAt: new Date(mtimeMs).toISOString() as Timestamp }
        : {}),
    };
  });

  const sharedCaches = (input.sharedCaches ?? []).map((c) => {
    const norm = normalizeCacheRelPath(c.path) ?? c.path;
    const abs = resolve(repoRoot, norm);
    const safe = !relative(repoRoot, abs).startsWith("..");
    const exists = safe && existsSync(abs);
    return {
      path: norm,
      strategy: (c.strategy ?? "cow") as "cow" | "symlink" | "copy",
      exists,
      sizeBytes: exists ? dirSizeBytes(abs, 4_000) : 0,
    };
  });

  const totalBytes = worktrees.reduce((sum, w) => sum + w.sizeBytes, 0);
  const reclaimableBytes = worktrees
    .filter((w) => w.stale)
    .reduce((sum, w) => sum + w.sizeBytes, 0);

  return {
    scannedAt: new Date(now).toISOString() as Timestamp,
    repoRoot,
    totalWorktrees: worktrees.length,
    staleWorktrees: worktrees.filter((w) => w.stale).length,
    totalBytes,
    reclaimableBytes,
    sharedCaches,
    worktrees,
  };
}

/**
 * Whether a worktree holds uncommitted or untracked files (ignored files don't count).
 * Rejects when Git can't tell, so a caller about to delete the worktree fails closed.
 */
export async function isWorktreeDirty(path: string): Promise<boolean> {
  const { stdout } = await execFileAsync(
    "git",
    [
      "--no-optional-locks",
      // Never walk up to an enclosing repository when this worktree's own `.git` is missing.
      "--git-dir=.git",
      "status",
      "--porcelain",
      // Explicit, because `status.showUntrackedFiles=no` would hide a person's new files.
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ],
    { cwd: resolve(path), timeout: 30_000, maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout.trim() !== "";
}

/**
 * Safely prunes stale (non-main, non-active) Git worktrees. Never touches the main checkout or
 * any worktree bound to an active run lease. A worktree with uncommitted or untracked files is
 * skipped, in a dry run too, unless `includeDirty` is true (ADR-0030, condition 4).
 */
export async function pruneStaleWorktrees(input: {
  repoRoot: string;
  targetPaths?: readonly string[];
  activeRunPaths?: ReadonlyMap<string, string>;
  staleAfterMs?: number;
  dryRun?: boolean;
  /** Also remove worktrees with uncommitted changes, losing that work. */
  includeDirty?: boolean;
  now?: number;
}): Promise<PruneResourcesResponse> {
  const scan = await scanWorktreesAndDisk({
    repoRoot: input.repoRoot,
    ...(input.activeRunPaths ? { activeRunPaths: input.activeRunPaths } : {}),
    ...(input.staleAfterMs !== undefined ? { staleAfterMs: input.staleAfterMs } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  const requested = input.targetPaths ? new Set(input.targetPaths.map(canonicalPath)) : null;
  const dryRun = input.dryRun === true;
  const includeDirty = input.includeDirty === true;
  const pruned: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  let reclaimedBytes = 0;

  for (const wt of scan.worktrees) {
    if (requested && !requested.has(canonicalPath(wt.path))) continue;
    if (wt.main) {
      if (requested) skipped.push({ path: wt.path, reason: "main worktree cannot be pruned" });
      continue;
    }
    if (wt.activeRunId) {
      skipped.push({ path: wt.path, reason: `bound to active run ${wt.activeRunId}` });
      continue;
    }
    if (!requested && !wt.stale) continue;
    const exists = existsSync(wt.path);
    if (exists && !includeDirty) {
      let dirty: boolean;
      try {
        dirty = await isWorktreeDirty(wt.path);
      } catch (err) {
        skipped.push({
          path: wt.path,
          reason: `could not check for uncommitted changes: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
      if (dirty) {
        skipped.push({ path: wt.path, reason: "worktree has uncommitted changes" });
        continue;
      }
    }
    if (!dryRun) {
      try {
        if (exists) {
          // Without --force Git repeats the check itself, which covers a file written since ours.
          await execFileAsync(
            "git",
            ["worktree", "remove", ...(includeDirty ? ["--force"] : []), wt.path],
            { cwd: scan.repoRoot, timeout: 30_000 },
          );
        }
      } catch (err) {
        skipped.push({
          path: wt.path,
          reason: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }
    pruned.push(wt.path);
    reclaimedBytes += wt.sizeBytes;
  }

  if (!dryRun) {
    try {
      await execFileAsync("git", ["worktree", "prune"], { cwd: scan.repoRoot, timeout: 15_000 });
    } catch {
      // non-fatal
    }
  }

  return { ok: true, dryRun, pruned, skipped, reclaimedBytes };
}
