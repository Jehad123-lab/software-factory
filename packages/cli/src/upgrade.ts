import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isCompiled } from "./install-paths.ts";
import type { UpgradeArgs } from "./upgrade-args.ts";

export const DEFAULT_RELEASE_API_URL =
  "https://api.github.com/repos/agentrail-co/software-factory/releases/latest";
export const DEFAULT_RELEASE_BASE_URL =
  "https://github.com/agentrail-co/software-factory/releases/download";

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;

export type InstallKind = "homebrew" | "npm" | "winget" | "source" | "standalone";

const managers: Record<"homebrew" | "npm" | "winget", { command: string; name: string }> = {
  homebrew: { name: "Homebrew", command: "brew upgrade agentrail-co/tap/factory" },
  npm: { name: "npm", command: "npm install -g agentrail-factory@latest" },
  winget: { name: "winget", command: "winget upgrade Agentrail.Factory" },
};

/** What a managed or source install should run instead of letting factory touch its files. */
export function manualUpgrade(kind: Exclude<InstallKind, "standalone">): {
  message: string;
  command: string;
} {
  if (kind === "source") {
    return {
      command: "git pull && bun install",
      message:
        "This factory runs from a source checkout. Update it with `git pull && bun install`, or install the standalone binary.",
    };
  }
  const { name, command } = managers[kind];
  return {
    command,
    message: `This factory is managed by ${name}. Run \`${command}\` instead.${kind === "npm" ? " (or `npx agentrail-factory@latest`)" : ""}`,
  };
}

/** Looks at the executable's path (and its resolved target) to find who installed it. */
export function detectInstallMethod(paths: readonly string[], compiled: boolean): InstallKind {
  const normalized = paths.map((path) => path.replace(/\\/g, "/").toLowerCase());
  const has = (pattern: RegExp) => normalized.some((path) => pattern.test(path));
  if (has(/\/node_modules\//)) return "npm";
  if (has(/\/microsoft\/winget\/(?:packages|links)\//)) return "winget";
  if (has(/\/cellar\/|\/homebrew\/|\/linuxbrew\//)) return "homebrew";
  return compiled ? "standalone" : "source";
}

function parseVersion(version: string) {
  const stripped = version.replace(/^v/, "");
  const hyphen = stripped.indexOf("-");
  const core = hyphen === -1 ? stripped : stripped.slice(0, hyphen);
  const pre = hyphen === -1 ? undefined : stripped.slice(hyphen + 1);
  const [major = 0, minor = 0, patch = 0] = core.split(".").map(Number);
  return { core: [major, minor, patch], pre: pre?.split(".") };
}

/** Semver precedence: -1 when a < b, 0 when equal, 1 when a > b. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index++) {
    const difference = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (difference) return difference < 0 ? -1 : 1;
  }
  if (!left.pre && !right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index++) {
    const x = left.pre[index];
    const y = right.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export type ReleaseTarget =
  | "darwin-arm64"
  | "darwin-x64"
  | "linux-x64"
  | "linux-arm64"
  | "linux-x64-musl"
  | "linux-arm64-musl"
  | "windows-x64"
  | "windows-arm64";

export function releaseTarget(
  platform: NodeJS.Platform,
  arch: string,
  musl: boolean,
): ReleaseTarget | undefined {
  if (arch !== "x64" && arch !== "arm64") return undefined;
  if (platform === "darwin") return `darwin-${arch}`;
  if (platform === "linux") return musl ? `linux-${arch}-musl` : `linux-${arch}`;
  if (platform === "win32") return `windows-${arch}`;
  return undefined;
}

export async function detectMusl(): Promise<boolean> {
  try {
    return (await readdir("/lib")).some((name) => name.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

export interface UpgradeIo {
  out: (text: string) => void;
  err: (text: string) => void;
  currentVersion: string;
  /** The running binary, as `process.execPath` reports it; null when unknown. */
  executablePath: string | null;
  env?: NodeJS.ProcessEnv;
  compiled?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  musl?: boolean;
  fetch?: typeof fetch;
  /** Unpacks a .tar.gz or .zip into a directory. Default: the system `tar`. */
  extract?: (archive: string, destination: string) => Promise<void>;
  /** Confirms a downloaded binary runs and reports `version`. Default: runs `--version`. */
  verifyBinary?: (path: string, version: string) => Promise<boolean>;
  rename?: typeof rename;
  signal?: AbortSignal;
}

function checkUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`${name} must use https (http only on loopback)`);
  }
  return value.replace(/\/+$/, "");
}

const defaultExtract = (archive: string, destination: string) =>
  new Promise<void>((resolve, reject) => {
    execFile(
      "tar",
      ["-xf", archive, "-C", destination, "--no-same-owner"],
      { windowsHide: true },
      (error, _stdout, stderr) =>
        error ? reject(new Error(`tar failed: ${stderr || error.message}`)) : resolve(),
    );
  });

const defaultVerifyBinary = (path: string, version: string) =>
  new Promise<boolean>((resolve) => {
    execFile(path, ["--version"], { timeout: 15_000, windowsHide: true }, (error, stdout) =>
      resolve(!error && stdout.trim() === version),
    );
  });

async function request(
  fetchImpl: typeof fetch,
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<Response> {
  const response = await fetchImpl(url, { signal, headers, redirect: "follow" });
  if (response.url) checkUrl(response.url, "redirect target");
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  return response;
}

async function download(
  fetchImpl: typeof fetch,
  url: string,
  destination: string,
  signal: AbortSignal,
): Promise<string> {
  const response = await request(fetchImpl, url, signal);
  if (!response.body) throw new Error(`GET ${url} returned no body`);
  const hash = createHash("sha256");
  const reader = response.body.getReader();
  const handle = await open(destination, "w");
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ARCHIVE_BYTES) throw new Error("archive is larger than expected");
      hash.update(value);
      await handle.write(value);
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

function checksumFor(sums: string, name: string): string | undefined {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match?.[2] === name) return match[1]?.toLowerCase();
  }
  return undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

interface SwapItem {
  rel: string;
  directory: boolean;
  optional: boolean;
}

/**
 * Replaces each installed item with its staged copy. Files on POSIX swap atomically (a hard
 * link keeps the old file until the new one is renamed over it). Directories, and every item
 * on Windows (where a running .exe can be renamed but not overwritten), move the old copy to
 * `.old` first. Any failure puts everything back.
 */
async function swapIn(
  prefix: string,
  staged: string,
  items: readonly SwapItem[],
  windows: boolean,
  move: typeof rename,
): Promise<void> {
  const done: Array<{ dest: string; old: string; existed: boolean; asideByRename: boolean }> = [];
  const rollback = async () => {
    for (const entry of done.reverse()) {
      try {
        if (!entry.existed) await rm(entry.dest, { recursive: true, force: true });
        else {
          if (entry.asideByRename) await rm(entry.dest, { recursive: true, force: true });
          await rename(entry.old, entry.dest);
          await rm(entry.old, { recursive: true, force: true });
        }
      } catch {
        // Keep restoring the rest.
      }
    }
  };
  try {
    for (const item of items) {
      const dest = join(prefix, item.rel);
      const source = join(staged, item.rel);
      const old = `${dest}.old`;
      if (!(await exists(source))) {
        if (item.optional) continue;
        throw new Error(`the archive has no ${item.rel}`);
      }
      await rm(old, { recursive: true, force: true });
      const existed = await exists(dest);
      const entry = { dest, old, existed, asideByRename: false };
      if (existed) {
        if (item.directory || windows) {
          await move(dest, old);
          entry.asideByRename = true;
        } else {
          try {
            await link(dest, old);
          } catch {
            await copyFile(dest, old);
          }
        }
      }
      done.push(entry);
      await mkdir(dirname(dest), { recursive: true });
      await move(source, dest);
    }
  } catch (error) {
    await rollback();
    throw error;
  }
  // A running Windows executable keeps its .old file until the next upgrade removes it.
  for (const entry of done) await rm(entry.old, { recursive: true, force: true }).catch(() => {});
}

function reporter(args: UpgradeArgs, io: UpgradeIo) {
  return {
    done(fields: Record<string, unknown>, text: string) {
      if (args.json) io.out(`${JSON.stringify({ ok: true, ...fields })}\n`);
      else io.out(`${text}\n`);
      return 0;
    },
    fail(message: string) {
      if (args.json) io.out(`${JSON.stringify({ ok: false, error: message })}\n`);
      else io.err(`factory: ${message}\n`);
      return 1;
    },
  };
}

/** `factory upgrade`: returns the process exit code. */
export async function upgrade(args: UpgradeArgs, io: UpgradeIo): Promise<number> {
  const { done, fail } = reporter(args, io);
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const windows = platform === "win32";
  const compiled = io.compiled ?? isCompiled;
  const executable = io.executablePath;

  const resolved = executable ? await realpath(executable).catch(() => executable) : null;
  const kind = detectInstallMethod(
    [executable, resolved].filter((path): path is string => Boolean(path)),
    compiled,
  );
  if (kind !== "standalone" && !args.force) {
    const { message, command } = manualUpgrade(kind);
    return done({ method: kind, current: io.currentVersion, action: "manual", command }, message);
  }
  if (!resolved) return fail("cannot tell where factory is installed");

  // The standard layout is <prefix>/bin/factory[.exe]. Anything else is not ours to replace.
  const binDir = dirname(resolved);
  const prefix = dirname(binDir);
  if (basename(binDir) !== "bin" || !/^factory(?:\.exe)?$/i.test(basename(resolved))) {
    return fail(`${resolved} is not in a standard install (<prefix>/bin/factory); not upgrading`);
  }

  const target = releaseTarget(platform, io.arch ?? process.arch, io.musl ?? (await detectMusl()));
  if (!target) return fail(`no release is published for ${platform}-${io.arch ?? process.arch}`);

  let apiUrl: string;
  let baseUrl: string;
  try {
    apiUrl = checkUrl(
      env.FACTORY_RELEASE_API_URL || DEFAULT_RELEASE_API_URL,
      "FACTORY_RELEASE_API_URL",
    );
    baseUrl = checkUrl(
      env.FACTORY_RELEASE_BASE_URL || DEFAULT_RELEASE_BASE_URL,
      "FACTORY_RELEASE_BASE_URL",
    );
  } catch (error) {
    return fail((error as Error).message);
  }

  const fetchImpl = io.fetch ?? fetch;
  const within = (ms: number) =>
    io.signal ? AbortSignal.any([io.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  const userAgent = { "User-Agent": `factory-cli/${io.currentVersion}` };

  let latest = args.version;
  if (!latest) {
    try {
      const response = await request(fetchImpl, apiUrl, within(30_000), {
        ...userAgent,
        Accept: "application/vnd.github+json",
      });
      const body = (await response.json()) as { tag_name?: unknown };
      const tag = typeof body.tag_name === "string" ? body.tag_name.replace(/^v/, "") : "";
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
        return fail("the release API returned no usable version");
      }
      latest = tag;
    } catch (error) {
      return fail(`cannot look up the latest release: ${(error as Error).message}`);
    }
  }

  const current = io.currentVersion;
  const comparison = compareVersions(latest, current);
  const updateAvailable = args.version ? comparison !== 0 : comparison > 0;
  if (args.check || !updateAvailable) {
    return done(
      { method: "standalone", current, latest, updateAvailable, target },
      updateAvailable
        ? `factory ${current} -> ${latest} available. Run \`factory upgrade\` to install it.`
        : `factory ${current} is up to date.`,
    );
  }

  const archiveName = `factory-${latest}-${target}.${windows ? "zip" : "tar.gz"}`;
  const releaseUrl = `${baseUrl}/v${latest}`;
  const staging = await mkdtemp(join(prefix, ".factory-upgrade-"));
  try {
    const signal = within(15 * 60_000);
    const sums = await (
      await request(fetchImpl, `${releaseUrl}/SHA256SUMS`, signal, userAgent)
    ).text();
    const expected = checksumFor(sums, archiveName);
    if (!expected) return fail(`SHA256SUMS has no entry for ${archiveName}`);
    const archive = join(staging, archiveName);
    const actual = await download(fetchImpl, `${releaseUrl}/${archiveName}`, archive, signal);
    if (actual !== expected) {
      return fail(`checksum mismatch for ${archiveName}; nothing was changed`);
    }

    const unpacked = join(staging, "unpacked");
    await mkdir(unpacked);
    await (io.extract ?? defaultExtract)(archive, unpacked);
    const roots = (await readdir(unpacked, { withFileTypes: true })).filter((entry) =>
      entry.isDirectory(),
    );
    const root = roots.length === 1 && roots[0] ? join(unpacked, roots[0].name) : undefined;
    const exe = windows ? ".exe" : "";
    if (!root || !(await exists(join(root, "bin", `factory${exe}`)))) {
      return fail(`${archiveName} does not contain bin/factory${exe}; nothing was changed`);
    }
    if (
      !(await (io.verifyBinary ?? defaultVerifyBinary)(join(root, "bin", `factory${exe}`), latest))
    ) {
      return fail(`the downloaded factory did not report version ${latest}; nothing was changed`);
    }

    await swapIn(
      prefix,
      root,
      [
        { rel: `bin/factory${exe}`, directory: false, optional: false },
        { rel: `bin/factory-net${exe}`, directory: false, optional: true },
        { rel: "share/factory", directory: true, optional: true },
      ],
      windows,
      io.rename ?? rename,
    );
    return done(
      { method: "standalone", previous: current, current: latest, target, updateAvailable: false },
      `Upgraded factory ${current} -> ${latest}. Restart any running runner service to use it.`,
    );
  } catch (error) {
    return fail(`upgrade failed: ${(error as Error).message}`);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
