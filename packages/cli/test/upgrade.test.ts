import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { run } from "../src/main.ts";
import {
  compareVersions,
  detectInstallMethod,
  manualUpgrade,
  releaseTarget,
  type UpgradeIo,
  upgrade,
} from "../src/upgrade.ts";
import type { UpgradeArgs } from "../src/upgrade-args.ts";

function parse(argv: string[]): UpgradeArgs {
  const parsed = parseArgs(["upgrade", ...argv]);
  if (parsed.command !== "upgrade") throw new Error(JSON.stringify(parsed));
  return parsed.args;
}

describe("factory upgrade arguments and detection", () => {
  it("parses flags and normalizes the version", () => {
    expect(parse(["--version", "v1.2.3", "--check", "--json", "--force"])).toEqual({
      version: "1.2.3",
      check: true,
      json: true,
      force: true,
    });
    expect(parseArgs(["upgrade", "--version", "latest"]).command).toBe("error");
    expect(parseArgs(["upgrade", "extra"]).command).toBe("error");
    expect(run(["upgrade", "--help"], { cwd: process.cwd() }).stdout).toContain("SHA256SUMS");
  });

  it("recognizes package managers before standalone installs", () => {
    const kind = (path: string, compiled = true) => detectInstallMethod([path], compiled);
    expect(kind("/opt/homebrew/Cellar/factory/0.1.0/bin/factory")).toBe("homebrew");
    expect(kind("/home/linuxbrew/.linuxbrew/bin/factory")).toBe("homebrew");
    expect(kind("/usr/local/lib/node_modules/agentrail-factory-linux-x64/bin/factory")).toBe("npm");
    expect(kind("/opt/homebrew/lib/node_modules/agentrail-factory-darwin-arm64/bin/factory")).toBe(
      "npm",
    );
    expect(kind("C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Packages\\X\\factory.exe")).toBe(
      "winget",
    );
    expect(kind("/home/a/.agentrail/bin/factory")).toBe("standalone");
    expect(kind("/home/a/.bun/bin/bun", false)).toBe("source");
    expect(manualUpgrade("homebrew").command).toBe("brew upgrade agentrail-co/tap/factory");
    expect(manualUpgrade("npm").command).toBe("npm install -g agentrail-factory@latest");
    expect(manualUpgrade("winget").command).toBe("winget upgrade Agentrail.Factory");
    expect(manualUpgrade("source").message).toContain("source checkout");
  });

  it("compares semver precedence, including prereleases", () => {
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("0.1.0", "v0.1.1")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBe(-1);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    // Hyphens inside a prerelease identifier are part of it, not separators:
    // "alpha-2" and "alpha-10" are single alphanumeric identifiers.
    expect(compareVersions("1.0.0-alpha-2", "1.0.0-alpha-10")).toBe(1);
    expect(compareVersions("1.0.0-alpha-10", "1.0.0-alpha-2")).toBe(-1);
    expect(compareVersions("1.0.0-rc-1", "1.0.0-rc")).toBe(1);
    expect(compareVersions("1.0.0-rc", "1.0.0-rc-1")).toBe(-1);
    expect(compareVersions("1.0.0-alpha-1", "1.0.0-alpha-1")).toBe(0);
  });

  it("maps platforms to the eight release targets", () => {
    expect(releaseTarget("darwin", "arm64", false)).toBe("darwin-arm64");
    expect(releaseTarget("darwin", "x64", false)).toBe("darwin-x64");
    expect(releaseTarget("linux", "x64", false)).toBe("linux-x64");
    expect(releaseTarget("linux", "arm64", true)).toBe("linux-arm64-musl");
    expect(releaseTarget("linux", "x64", true)).toBe("linux-x64-musl");
    expect(releaseTarget("win32", "x64", false)).toBe("windows-x64");
    expect(releaseTarget("win32", "arm64", false)).toBe("windows-arm64");
    expect(releaseTarget("freebsd", "x64", false)).toBeUndefined();
    expect(releaseTarget("linux", "ia32", false)).toBeUndefined();
  });
});

describe("factory upgrade against a loopback release server", () => {
  let root: string;
  let server: Server;
  let origin: string;
  let files: Map<string, Buffer>;
  const requests: string[] = [];

  const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

  async function archive(version: string, marker: string): Promise<Buffer> {
    const top = `factory-${version}-linux-x64`;
    const stage = join(root, `build-${version}-${marker}`);
    await mkdir(join(stage, top, "bin"), { recursive: true });
    await mkdir(join(stage, top, "share", "factory", "web"), { recursive: true });
    await writeFile(join(stage, top, "bin", "factory"), `factory ${marker}\n`);
    await writeFile(join(stage, top, "bin", "factory-net"), `net ${marker}\n`);
    await writeFile(join(stage, top, "share", "factory", "web", "index.html"), marker);
    const tarball = join(root, `${top}-${marker}.tar.gz`);
    execFileSync("tar", ["-czf", tarball, "-C", stage, top]);
    return readFile(tarball);
  }

  function publish(version: string, data: Buffer, checksum = sha(data)) {
    const name = `factory-${version}-linux-x64.tar.gz`;
    files.set(`/v${version}/${name}`, data);
    files.set(`/v${version}/SHA256SUMS`, Buffer.from(`${checksum}  ${name}\n`));
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "upgrade-"));
    files = new Map();
    requests.length = 0;
    server = createServer((request, response) => {
      requests.push(request.url ?? "");
      if (request.url === "/api/latest") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ tag_name: "v0.3.0" }));
        return;
      }
      const body = files.get(request.url ?? "");
      if (!body) {
        response.statusCode = 404;
        response.end();
        return;
      }
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  async function install(): Promise<string> {
    const prefix = join(root, "prefix");
    await mkdir(join(prefix, "bin"), { recursive: true });
    await mkdir(join(prefix, "share", "factory"), { recursive: true });
    await writeFile(join(prefix, "bin", "factory"), "factory old\n");
    await writeFile(join(prefix, "bin", "factory-net"), "net old\n");
    await writeFile(join(prefix, "share", "factory", "stale.txt"), "stale");
    await writeFile(join(prefix, "bin", "unrelated"), "keep me");
    return prefix;
  }

  function io(prefix: string, over: Partial<UpgradeIo> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const options: UpgradeIo = {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      currentVersion: "0.1.0",
      executablePath: join(prefix, "bin", "factory"),
      compiled: true,
      platform: "linux",
      arch: "x64",
      musl: false,
      env: {
        FACTORY_RELEASE_API_URL: `${origin}/api/latest`,
        FACTORY_RELEASE_BASE_URL: origin,
      },
      verifyBinary: async () => true,
      ...over,
    };
    return { options, out, err };
  }

  it("--check reports the versions and changes nothing", async () => {
    const prefix = await install();
    const h = io(prefix);
    expect(await upgrade(parse(["--check", "--json"]), h.options)).toBe(0);
    expect(JSON.parse(h.out.join(""))).toMatchObject({
      ok: true,
      current: "0.1.0",
      latest: "0.3.0",
      updateAvailable: true,
      target: "linux-x64",
    });
    expect(requests).toEqual(["/api/latest"]);
    expect(await readFile(join(prefix, "bin", "factory"), "utf8")).toBe("factory old\n");
  });

  it("reports up to date without downloading", async () => {
    const prefix = await install();
    const h = io(prefix, { currentVersion: "0.3.0" });
    expect(await upgrade(parse([]), h.options)).toBe(0);
    expect(h.out.join("")).toContain("up to date");
    expect(requests).toEqual(["/api/latest"]);
  });

  it("downloads, verifies and atomically replaces the installed files", async () => {
    const prefix = await install();
    publish("0.3.0", await archive("0.3.0", "new"));
    const verified: string[] = [];
    const h = io(prefix, {
      verifyBinary: async (path, version) => {
        verified.push(`${await readFile(path, "utf8")}@${version}`);
        return true;
      },
    });
    expect(await upgrade(parse([]), h.options)).toBe(0);
    expect(h.out.join("")).toContain("0.1.0 -> 0.3.0");
    expect(verified).toEqual(["factory new\n@0.3.0"]);
    expect(await readFile(join(prefix, "bin", "factory"), "utf8")).toBe("factory new\n");
    expect(await readFile(join(prefix, "bin", "factory-net"), "utf8")).toBe("net new\n");
    expect(await readFile(join(prefix, "share", "factory", "web", "index.html"), "utf8")).toBe(
      "new",
    );
    // The old share directory is replaced whole, and unrelated files are untouched.
    expect(await readdir(join(prefix, "share", "factory"))).toEqual(["web"]);
    expect(await readFile(join(prefix, "bin", "unrelated"), "utf8")).toBe("keep me");
    // No staging directory or .old leftovers.
    expect((await readdir(prefix)).sort()).toEqual(["bin", "share"]);
    expect((await readdir(join(prefix, "bin"))).sort()).toEqual([
      "factory",
      "factory-net",
      "unrelated",
    ]);
  });

  it("installs an explicit older version without consulting the API", async () => {
    const prefix = await install();
    publish("0.0.9", await archive("0.0.9", "older"));
    const h = io(prefix);
    expect(await upgrade(parse(["--version", "0.0.9", "--json"]), h.options)).toBe(0);
    expect(requests.includes("/api/latest")).toBe(false);
    expect(await readFile(join(prefix, "bin", "factory"), "utf8")).toBe("factory older\n");
  });

  it("fails closed when the checksum does not match", async () => {
    const prefix = await install();
    const data = await archive("0.3.0", "tampered");
    publish("0.3.0", data, sha(Buffer.from("something else")));
    const h = io(prefix);
    expect(await upgrade(parse([]), h.options)).toBe(1);
    expect(h.err.join("")).toContain("checksum mismatch");
    expect(await readFile(join(prefix, "bin", "factory"), "utf8")).toBe("factory old\n");
    expect(await readFile(join(prefix, "share", "factory", "stale.txt"), "utf8")).toBe("stale");
    expect((await readdir(prefix)).sort()).toEqual(["bin", "share"]);
  });

  it("fails when SHA256SUMS lacks the archive, or the binary does not run", async () => {
    const prefix = await install();
    const data = await archive("0.3.0", "x");
    files.set("/v0.3.0/factory-0.3.0-linux-x64.tar.gz", data);
    files.set("/v0.3.0/SHA256SUMS", Buffer.from(`${sha(data)}  other.tar.gz\n`));
    const missing = io(prefix);
    expect(await upgrade(parse([]), missing.options)).toBe(1);
    expect(missing.err.join("")).toContain("no entry");

    publish("0.3.0", data);
    const broken = io(prefix, { verifyBinary: async () => false });
    expect(await upgrade(parse([]), broken.options)).toBe(1);
    expect(await readFile(join(prefix, "bin", "factory"), "utf8")).toBe("factory old\n");
  });

  it("rolls everything back when a later replacement fails", async () => {
    const prefix = await install();
    publish("0.3.0", await archive("0.3.0", "new"));
    const failing: typeof rename = async (from, to) => {
      if (
        String(from).includes(`${join("unpacked")}`) &&
        String(to).endsWith(join("share", "factory"))
      ) {
        throw new Error("simulated disk error");
      }
      return rename(from, to);
    };
    const h = io(prefix, { rename: failing });
    expect(await upgrade(parse([]), h.options)).toBe(1);
    expect(h.err.join("")).toContain("simulated disk error");
    expect(await readFile(join(prefix, "bin", "factory"), "utf8")).toBe("factory old\n");
    expect(await readFile(join(prefix, "bin", "factory-net"), "utf8")).toBe("net old\n");
    expect(await readFile(join(prefix, "share", "factory", "stale.txt"), "utf8")).toBe("stale");
    expect((await readdir(prefix)).sort()).toEqual(["bin", "share"]);
    expect((await readdir(join(prefix, "bin"))).sort()).toEqual([
      "factory",
      "factory-net",
      "unrelated",
    ]);
  });

  it("swaps through .old on Windows layouts", async () => {
    const prefix = join(root, "win");
    await mkdir(join(prefix, "bin"), { recursive: true });
    await writeFile(join(prefix, "bin", "factory.exe"), "old exe");
    const top = "factory-0.3.0-windows-x64";
    const data = Buffer.from("zip bytes");
    publishRaw(`/v0.3.0/${top}.zip`, data);
    const moves: string[] = [];
    const h = io(prefix, {
      platform: "win32",
      executablePath: join(prefix, "bin", "factory.exe"),
      extract: async (_archive, destination) => {
        await mkdir(join(destination, top, "bin"), { recursive: true });
        await writeFile(join(destination, top, "bin", "factory.exe"), "new exe");
      },
      rename: async (from, to) => {
        moves.push(String(to).replace(prefix, ""));
        return rename(from, to);
      },
    });
    expect(await upgrade(parse([]), h.options)).toBe(0);
    expect(await readFile(join(prefix, "bin", "factory.exe"), "utf8")).toBe("new exe");
    expect(moves[0]).toMatch(/factory\.exe\.old$/);

    function publishRaw(path: string, body: Buffer) {
      files.set(path, body);
      files.set("/v0.3.0/SHA256SUMS", Buffer.from(`${sha(body)}  ${path.split("/").at(-1)}\n`));
    }
  });

  it("only talks to https origins, plus loopback http", async () => {
    const prefix = await install();
    const h = io(prefix, { env: { FACTORY_RELEASE_API_URL: "http://example.test/api" } });
    expect(await upgrade(parse([]), h.options)).toBe(1);
    expect(h.err.join("")).toContain("must use https");
  });

  it("refuses an unexpected install layout even with --force", async () => {
    const stray = join(root, "elsewhere", "tool");
    await mkdir(dirname(stray), { recursive: true });
    await writeFile(stray, "x");
    const h = io(root, { executablePath: stray });
    expect(await upgrade(parse(["--force"]), h.options)).toBe(1);
    expect(h.err.join("")).toContain("not in a standard install");
    expect(requests).toEqual([]);
  });

  it("advises instead of modifying managed and source installs", async () => {
    const cases: Array<[string, boolean, string]> = [
      [
        "/opt/homebrew/Cellar/factory/0.1.0/bin/factory",
        true,
        "brew upgrade agentrail-co/tap/factory",
      ],
      [
        "/usr/lib/node_modules/agentrail-factory-linux-x64/bin/factory",
        true,
        "npm install -g agentrail-factory@latest",
      ],
      [
        "C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Agentrail\\factory.exe",
        true,
        "winget upgrade Agentrail.Factory",
      ],
      ["/usr/local/bin/bun", false, "git pull"],
    ];
    for (const [path, compiled, command] of cases) {
      const h = io(root, { executablePath: path, compiled });
      expect(await upgrade(parse(["--json"]), h.options)).toBe(0);
      expect(JSON.parse(h.out.join(""))).toMatchObject({ action: "manual" });
      expect(h.out.join("")).toContain(command);
    }
    expect(requests).toEqual([]);
  });
});
