import type { Actor, EventEnvelope, EventId, Sha256 } from "@agentrail/contracts";
import type { BlobLedger, ContentReference } from "./blob-ledger.ts";

export const retentionClasses = [
  "previews",
  "restricted_artifacts",
  "restricted_context",
  "traces",
  "transcripts",
] as const;
export type RetentionClass = (typeof retentionClasses)[number];
export type Retention = { maxAgeDays: Partial<Record<RetentionClass, number>> };
export type AppliedPolicy = {
  class: RetentionClass;
  maxAgeDays: number;
  teamPolicyDigest?: Sha256;
  repoConfigDigest?: Sha256;
};
export type PolicySource = { retention: Retention; digest: Sha256 };
export type Expiry = {
  refEvent: EventId;
  artifactId?: string;
  sha256: Sha256;
  reason: "retention";
  policy: AppliedPolicy;
  tombstonedAt: string;
};
export type TombstoneInfo =
  | Expiry
  | { sha256: Sha256; reason: "manual" | "retention" | "secret_detected"; tombstonedAt: string };

export function validRetention(value: unknown): value is Retention {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 1 ||
    !("maxAgeDays" in value)
  )
    return false;
  const limits = value.maxAgeDays;
  return (
    !!limits &&
    typeof limits === "object" &&
    !Array.isArray(limits) &&
    Object.keys(limits).length > 0 &&
    Object.entries(limits).every(
      ([k, d]) =>
        retentionClasses.some((c) => c === k) && Number.isInteger(d) && d >= 1 && d <= 36500,
    )
  );
}

export function withinRetentionCeiling(repo: Retention, team?: Retention) {
  return (
    validRetention(repo) &&
    (!team || validRetention(team)) &&
    retentionClasses.every(
      (k) =>
        repo.maxAgeDays[k] === undefined ||
        team?.maxAgeDays[k] === undefined ||
        repo.maxAgeDays[k] <= team.maxAgeDays[k],
    )
  );
}

export function effectiveRetention(
  classes: readonly RetentionClass[],
  team?: PolicySource,
  repo?: PolicySource,
): AppliedPolicy | undefined {
  let best: AppliedPolicy | undefined;
  for (const cls of retentionClasses) {
    if (!classes.includes(cls)) continue;
    const days = Math.min(
      team?.retention.maxAgeDays[cls] ?? Infinity,
      repo?.retention.maxAgeDays[cls] ?? Infinity,
    );
    if (Number.isFinite(days) && (!best || days < best.maxAgeDays))
      best = {
        class: cls,
        maxAgeDays: days,
        ...(team &&
          classes.some((k) => team.retention.maxAgeDays[k] !== undefined) && {
            teamPolicyDigest: team.digest,
          }),
        ...(repo &&
          classes.some((k) => repo.retention.maxAgeDays[k] !== undefined) && {
            repoConfigDigest: repo.digest,
          }),
      };
  }
  return best;
}

export function retentionExpiry(
  ref: ContentReference,
  team: PolicySource | undefined,
  now: number,
): Expiry | undefined {
  const policy = effectiveRetention(ref.classes, team, ref.repo);
  if (!policy || Date.parse(ref.createdAt) + policy.maxAgeDays * 86400000 > now) return;
  return {
    refEvent: ref.refEvent,
    sha256: ref.sha256,
    ...(ref.artifactId && { artifactId: ref.artifactId }),
    reason: "retention",
    policy,
    tombstonedAt: new Date(now).toISOString(),
  };
}

/** The coordinator supplies a fenced transaction. appendAndQueue persists both
 * the immutable event and a retryable collection job in that same transaction. */
export interface SweepTransaction {
  ledger: BlobLedger;
  now: number;
  team?: PolicySource;
  appendAndQueue(stream: string, expiry: Expiry): Promise<void>;
}
export async function sweepRetention(
  candidates: readonly Pick<ContentReference, "refEvent" | "sha256">[],
  limit: number,
  transaction: <T>(work: (tx: SweepTransaction) => Promise<T>) => Promise<T>,
) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("invalid batch limit");
  let appended = 0;
  for (const key of candidates.slice(0, limit)) {
    const changed = await transaction(async (tx) => {
      if (!tx.ledger.inventoried()) throw new Error("retention inventory incomplete");
      const ref = tx.ledger.reference(key.refEvent, key.sha256);
      if (!ref || tx.ledger.tombstone(ref)) return false;
      const expiry = retentionExpiry(ref, tx.team ?? tx.ledger.team(), tx.now);
      if (!expiry) return false;
      await tx.appendAndQueue(ref.stream, expiry);
      return true;
    });
    if (changed) appended++;
  }
  return appended;
}

/** Run from committed queue work, under the same generation fence and per-hash
 * lock as staging, hold changes and downloads. Retry exceptions after restart. */
export async function collectExpired(
  hash: Sha256,
  locked: <T>(hash: Sha256, work: (ledger: BlobLedger) => Promise<T>) => Promise<T>,
  remove: (hash: Sha256) => Promise<void>,
) {
  return locked(hash, async (ledger) => {
    if (!ledger.collectible(hash)) return false;
    await remove(hash);
    return true;
  });
}

/** Runtime check at the v2 event boundary before the ledger indexes the payload. */
export function validExpiry(v: unknown): v is Expiry {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  if (
    Object.keys(r).some(
      (k) => !["refEvent", "artifactId", "sha256", "reason", "policy", "tombstonedAt"].includes(k),
    )
  )
    return false;
  const hash = (h: unknown) => typeof h === "string" && /^sha256:[a-f0-9]{64}$/.test(h);
  const p = r.policy as Record<string, unknown> | undefined;
  return (
    typeof r.refEvent === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}:[1-9][0-9]{0,15}$/.test(r.refEvent) &&
    (r.artifactId === undefined ||
      (typeof r.artifactId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(r.artifactId))) &&
    hash(r.sha256) &&
    r.reason === "retention" &&
    typeof r.tombstonedAt === "string" &&
    Number.isFinite(Date.parse(r.tombstonedAt)) &&
    !!p &&
    typeof p === "object" &&
    Object.keys(p).every((k) =>
      ["class", "maxAgeDays", "teamPolicyDigest", "repoConfigDigest"].includes(k),
    ) &&
    retentionClasses.some((k) => k === p.class) &&
    Number.isInteger(p.maxAgeDays) &&
    Number(p.maxAgeDays) >= 1 &&
    Number(p.maxAgeDays) <= 36500 &&
    (p.teamPolicyDigest === undefined || hash(p.teamPolicyDigest)) &&
    (p.repoConfigDigest === undefined || hash(p.repoConfigDigest))
  );
}

/** Serialize a hash across staging, cache fetches and collection within one
 * fenced writer. For multi-hash writes acquire keys in a stable order. */
export function blobLocks() {
  const tails = new Map<Sha256, Promise<void>>();
  async function withHash<T>(hash: Sha256, work: () => Promise<T>): Promise<T> {
    const prior = tails.get(hash);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    tails.set(hash, done);
    try {
      await prior;
      return await work();
    } finally {
      release();
      if (tails.get(hash) === done) tails.delete(hash);
    }
  }
  return async <T>(hashes: readonly Sha256[], work: () => Promise<T>) => {
    const sorted = [...new Set(hashes)].sort();
    const enter = (i: number): Promise<T> =>
      i === sorted.length ? work() : withHash(sorted[i]!, () => enter(i + 1));
    return enter(0);
  };
}

/** Run at startup and hourly. A committed policy change calls trigger(); if a
 * pass is running, rescan after it finishes. Each page advances an opaque,
 * stable reference cursor, including pages with no expired references. */
export function startRetentionSweeper(
  page: (
    after: string | undefined,
    limit: number,
  ) => Promise<{ refs: Pick<ContentReference, "refEvent" | "sha256">[]; next?: string }>,
  transaction: <T>(work: (tx: SweepTransaction) => Promise<T>) => Promise<T>,
  onError: (error: unknown) => void,
  limit = 128,
) {
  let active: Promise<void> | undefined,
    dirty = false,
    closed = false;
  async function scan() {
    while (dirty && !closed) {
      dirty = false;
      let after: string | undefined;
      const seen = new Set<string>();
      do {
        const p = await page(after, limit);
        if (p.refs.length > limit || (p.next !== undefined && seen.has(p.next)))
          throw new Error("invalid retention page");
        if (p.next !== undefined) seen.add(p.next);
        await sweepRetention(p.refs, limit, transaction);
        after = p.next;
      } while (after !== undefined && !closed);
    }
  }
  function trigger() {
    if (closed) return Promise.resolve();
    dirty = true;
    active ??= scan()
      .catch(onError)
      .finally(() => {
        active = undefined;
        if (dirty && !closed) void trigger();
      });
    return active;
  }
  const timer = setInterval(trigger, 3600000);
  timer.unref?.();
  void trigger();
  return {
    trigger,
    async close() {
      closed = true;
      clearInterval(timer);
      await active;
    },
  };
}

/** Used by the run and context deciders inside the core command transaction.
 * Local/system-only admission and the core writer fence precede this decision. */
export function decideRetention(
  ledger: BlobLedger,
  cmd: { stream: string; actor: Actor; body: { refEvent: EventId; sha256: Sha256 } },
  now: number,
) {
  if (!ledger.inventoried()) throw new Error("retention inventory incomplete");
  const ref = ledger.reference(cmd.body.refEvent, cmd.body.sha256);
  if (
    cmd.actor.kind !== "system" ||
    cmd.actor.component !== "retention" ||
    !ref ||
    ref.stream !== cmd.stream
  )
    throw new Error("invalid retention command");
  if (ledger.tombstone(ref)) return [];
  const payload = retentionExpiry(ref, ledger.team(), now);
  return payload ? [{ type: "artifact.tombstoned", typeVersion: 2, payload }] : [];
}

/** Core records this queue change in the same commit as the tombstone. */
export function retentionIntents(event: EventEnvelope) {
  if (
    event.type !== "artifact.tombstoned" ||
    event.typeVersion !== 2 ||
    !validExpiry(event.payload)
  )
    return {};
  const { refEvent, sha256 } = event.payload;
  return {
    effects: [
      { key: `retention:${refEvent}:${sha256}`, request: { kind: "retention.collect", sha256 } },
    ],
  };
}
