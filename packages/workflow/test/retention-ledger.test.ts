import type { EventEnvelope } from "@agentrail/contracts";
import { type Domain, engine } from "@agentrail/core";
import { journal } from "@agentrail/store";
import { expect, it } from "vitest";
import { blobLedger, type ContentReference, foldBlobEvent } from "../src/blob-ledger.ts";
import { hashBytes } from "../src/canonical.ts";
import { memoryStore } from "../src/memory-store.ts";
import {
  blobLocks,
  collectExpired,
  decideRetention,
  type Expiry,
  retentionExpiry,
  retentionIntents,
  startRetentionSweeper,
  sweepRetention,
  validRetention,
  withinRetentionCeiling,
} from "../src/retention.ts";

const hash = hashBytes("shared");
const ref: ContentReference = {
  refEvent: "n:1",
  sha256: hash,
  sensitivity: "restricted",
  classes: ["restricted_artifacts", "transcripts"],
  createdAt: new Date(0).toISOString(),
  stream: "run:r_a",
};
const day = 86400000;
const team = {
  retention: { maxAgeDays: { transcripts: 1, restricted_artifacts: 1 } },
  digest: hashBytes("team"),
};
it("validates policy and resolves ties and latest team ceiling at the exact boundary", () => {
  for (const d of [0, 36501, 1.5, "1"])
    expect(validRetention({ maxAgeDays: { transcripts: d } })).toBe(false);
  for (const bad of [
    { maxAgeDays: {} },
    { maxAgeDays: { other: 1 } },
    { maxAgeDays: { transcripts: 1 }, other: true },
  ])
    expect(validRetention(bad)).toBe(false);
  expect(withinRetentionCeiling({ maxAgeDays: { transcripts: 2 } }, team.retention)).toBe(false);
  expect(retentionExpiry(ref, team, day - 1)).toBeUndefined();
  expect(retentionExpiry(ref, undefined, day * 5)).toBeUndefined();
  expect(retentionExpiry(ref, team, day)?.policy.class).toBe("restricted_artifacts");
});

it("commits expiry per reference before unlink, keeps shared references and standby holds, and retries failed collection", async () => {
  const ledger = blobLedger();
  const newer: ContentReference = {
    ...ref,
    refEvent: "n:2",
    createdAt: new Date(day).toISOString(),
  };
  ledger.register([ref, newer]);
  ledger.inventory("n:2");
  const decision = (now: number, id?: ContentReference["refEvent"]) =>
    ledger.read(hash, { restricted: true, now, team, ...(id && { refEvent: id }) });
  expect(decision(day, "n:1")).toEqual({ state: "lapsed" });
  expect(decision(day)).toEqual({ state: "live" });
  const committed: Expiry[] = [];
  let now = day;
  const sweep = () =>
    sweepRetention([ref, newer], 2, async (work) =>
      work({
        ledger,
        team,
        now,
        async appendAndQueue(_stream, expiry) {
          ledger.expire(expiry);
          committed.push(expiry);
        },
      }),
    );
  expect(await sweep()).toBe(1);
  expect(decision(day, "n:1")).toMatchObject({ state: "tombstoned" });
  expect(ledger.collectible(hash)).toBe(false);
  ledger.hold(hash, "active-run", true);
  now += day;
  expect(await sweep()).toBe(1);
  expect(await sweep()).toBe(0);
  expect(committed.map((t) => t.refEvent)).toEqual(["n:1", "n:2"]);
  expect(decision(now)).toMatchObject({ state: "tombstoned", tombstone: { refEvent: "n:2" } });
  expect(ledger.read(hash, { restricted: false, now })).toEqual({ state: "missing" });
  expect(ledger.read(hash, { restricted: true, now, standby: true })).toEqual({ state: "live" });
  expect(ledger.collectible(hash)).toBe(false);
  ledger.hold(hash, "active-run", false);
  const original = JSON.stringify(committed);
  const replay = blobLedger();
  replay.register([ref, newer]);
  for (const payload of committed)
    foldBlobEvent(replay, {
      type: "artifact.tombstoned",
      actor: { kind: "system", component: "retention" },
      typeVersion: 2,
      occurredAt: payload.tombstonedAt,
      stream: ref.stream,
      payload,
    } as EventEnvelope);
  expect(replay.collectible(hash)).toBe(false);
  replay.inventory("n:4");
  expect(replay.collectible(hash)).toBe(true);
  await expect(
    collectExpired(
      hash,
      (_hash, fn) => fn(replay),
      async () => {
        throw new Error("crash");
      },
    ),
  ).rejects.toThrow("crash");
  expect(
    await collectExpired(
      hash,
      (_hash, fn) => fn(replay),
      async () => {},
    ),
  ).toBe(true);
  expect(JSON.stringify(committed)).toBe(original);
});

it("rejects cross-class registration atomically, preserves v1 hash-wide deletion and protects legacy mixed bytes", () => {
  const ledger = blobLedger();
  ledger.register([ref]);
  const other = { ...ref, sensitivity: "normal" as const };
  expect(ledger.register([{ ...other, sha256: hashBytes("unseen") }, other])).toEqual({
    ok: false,
    error: "conflict",
  });
  expect(ledger.classification(hashBytes("unseen"))).toBeUndefined();
  ledger.register([other], true);
  expect(ledger.classification(hash)).toBe("restricted");
  ledger.expire({ sha256: hash, tombstonedAt: ref.createdAt, reason: "manual" });
  expect(ledger.register([ref])).toEqual({ ok: false, error: "conflict" });
  expect(ledger.read(hash, { restricted: true, now: 0 })).toEqual({
    state: "tombstoned",
    tombstone: { reason: "manual", sha256: hash, tombstonedAt: ref.createdAt },
  });
});

it("retains transitive members through surviving parents and execution holds, independently of audit citations", () => {
  const ledger = blobLedger(),
    nested = hashBytes("archive"),
    inner = hashBytes("inner");
  ledger.register([ref]);
  ledger.bundle(hash, [nested]);
  ledger.bundle(nested, [inner]);
  ledger.inventory("n:1");
  expect(ledger.collectible(inner)).toBe(false);
  ledger.operational("run:r_a", [hash]);
  ledger.expire(retentionExpiry(ref, team, day)!);
  ledger.cite("n:3", inner);
  expect(ledger.read(inner, { restricted: true, now: day })).toEqual({ state: "missing" });
  expect(ledger.read(inner, { restricted: true, standby: true, now: day })).toEqual({
    state: "live",
  });
  ledger.releaseRun("run:r_a");
  expect(ledger.collectible(inner)).toBe(true);
  expect(ledger.citations("n:3")).toEqual([inner]);
});

it("keeps the original journal and a committed collection job across unlink and rebuild", async () => {
  const store = memoryStore();
  const ledger = blobLedger();
  const body = "immutable evidence",
    sha256 = hashBytes(body);
  const manifest = {
    type: "harness/transcript",
    hash: sha256,
    name: "transcript",
    sensitivity: "restricted",
    derivedFrom: [],
  };
  const domain: Domain<{ kind: "seed" | "sweep" }, Record<string, never>> = {
    projections: {},
    accepts: () => true,
    intents: retentionIntents,
    decide(cmd, _state, now) {
      if (cmd.body.kind === "seed")
        return [{ type: "artifact.recorded", typeVersion: 1, payload: { manifest } }];
      return decideRetention(ledger, { ...cmd, body: { refEvent: "test:1", sha256 } }, now);
    },
  };
  let now = 0;
  const core = engine(store, "test", domain, () => now);
  const actor = { kind: "system", component: "retention" } as const;
  await core.handle({ stream: ref.stream, key: "seed", actor, body: { kind: "seed" } });
  for (const event of await core.history()) foldBlobEvent(ledger, event);
  ledger.inventory("test:1");
  ledger.setTeam(team);
  now = day;
  const stop = () =>
    store.transaction(async (tx) => {
      const log = journal(tx),
        last = await log.head();
      const bodies = [];
      for (let i = 1; i <= (last?.position ?? 0); i++) bodies.push(await log.body(i));
      return bodies;
    });
  const prior = await stop();
  await core.handle({ stream: ref.stream, key: "sweep", actor, body: { kind: "sweep" } });
  const history = await core.history();
  const expiry = history.at(-1);
  if (!expiry) throw new Error("missing tombstone");
  foldBlobEvent(ledger, expiry);
  const committed = await stop();
  expect(committed.slice(0, prior.length)).toEqual(prior);
  expect(await store.transaction((tx) => tx.next("effect", now))).toMatchObject({
    key: `retention:test:1:${sha256}`,
  });
  const blobs = new Map([[sha256, body]]);
  await collectExpired(
    sha256,
    (_h, fn) => fn(ledger),
    async (h) => {
      blobs.delete(h);
    },
  );
  expect(blobs.size).toBe(0);
  expect(await stop()).toEqual(committed);
  const rebuilt = blobLedger();
  for (const event of history) foldBlobEvent(rebuilt, event);
  expect(rebuilt.read(sha256, { restricted: true, now })).toMatchObject({ state: "tombstoned" });
});

it("serializes publication and collection on the same bytes, and rechecks liveness after a staged put", async () => {
  const lock = blobLocks(),
    ledger = blobLedger();
  ledger.register([ref]);
  ledger.expire(retentionExpiry(ref, team, day)!);
  let release!: () => void;
  ledger.inventory("n:2");
  const uploading = new Promise<void>((resolve) => {
    release = resolve;
  });
  const publication = lock([hash], async () => {
    await uploading;
    ledger.register([{ ...ref, refEvent: "n:7" }]);
  });
  let unlinked = false;
  const collection = collectExpired(
    hash,
    (h, fn) => lock([h], () => fn(ledger)),
    async () => {
      unlinked = true;
    },
  );
  release();
  await publication;
  expect(await collection).toBe(false);
  expect(unlinked).toBe(false);
});

it("rejects a retention scan whose page cursors cycle back to an earlier cursor", async () => {
  const errors: unknown[] = [];
  let calls = 0;
  const cycling = startRetentionSweeper(
    async (after) => {
      calls++;
      if (calls > 10) throw new Error("cursor cycle was not detected");
      return { refs: [], next: after === "a" ? "b" : "a" };
    },
    async () => {
      throw new Error("no refs expected");
    },
    (error) => errors.push(error),
  );
  for (let i = 0; i < 100 && errors.length === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 1));
  await cycling.close();
  expect(calls).toBeLessThanOrEqual(3);
  expect(errors).toEqual([new Error("invalid retention page")]);

  const terminatingErrors: unknown[] = [];
  let terminatingCalls = 0;
  const terminating = startRetentionSweeper(
    async (after) => {
      terminatingCalls++;
      return after === "b" ? { refs: [] } : { refs: [], next: after === undefined ? "a" : "b" };
    },
    async () => {
      throw new Error("no refs expected");
    },
    (error) => terminatingErrors.push(error),
  );
  for (let i = 0; i < 100 && terminatingCalls < 3; i++)
    await new Promise((resolve) => setTimeout(resolve, 1));
  await terminating.close();
  expect(terminatingCalls).toBe(3);
  expect(terminatingErrors).toEqual([]);
});
