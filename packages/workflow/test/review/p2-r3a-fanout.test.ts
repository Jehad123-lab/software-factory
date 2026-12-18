/**
 * P2-R3a's fanout findings (Wave 3b, P2-F45), each reproduced from the review's probe
 * (`/private/tmp/p2-r3a-05314df-probes.ts`) through the real engine and scheduler with the
 * scripted executor, gates and integrator, on the fixture's fake clock:
 *
 * - H7: two partitions can't own one path, at compile time and on the paths a branch changed;
 * - H8: a merge's statistics are read before the run classifies it and moves on, and a merge
 *   whose statistics can't be read is never taken for an empty one;
 * - M4: a person keeps one branch, and the compiler says so;
 * - L3: a selection judge's ranking is the choice among the branches that passed their gates.
 *
 * Every run ends by checking that each event is a valid catalog event and that a replay of the
 * log gives the stored projections.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type ChangeStats,
  type CompiledFactory,
  compileFactory,
  configDigestOf,
  decideRun,
  type FactoryDocument,
  type GateScript,
  type GitChange,
  gitChangeHash,
  globsMayOverlap,
  type IntegrateScript,
  integrateRef,
  partitionClaims,
  scriptedIntegrator,
  UNKNOWN_CHANGE,
} from "../../src/index.ts";
import { factoryYaml, type Harness, loadAgent, requester, runnerYaml, setup } from "../fixture.ts";

const NAME = "acme.fanout";
const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

const branchStage = {
  kind: "agent",
  agent: "implementer",
  permissions: "workspace_write",
  outputs: ["change"],
};

function flow(stages: unknown[], spec: Record<string, unknown> = {}): FactoryDocument {
  return {
    file: ".factory/workflows/fanout.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: NAME, version: 1 },
      spec: {
        artifacts: { change: { type: "git/change" } },
        stages,
        gates: {
          tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" },
          judge: { kind: "llm_judge", rubric: "rubrics/change.md", enforcement: "advisory" },
        },
        ...spec,
      },
    },
  };
}

const compile = (stages: unknown[]) =>
  compileFactory([factoryYaml(), runnerYaml, flow(stages)], { loadAgent });

async function compiled(stages: unknown[]): Promise<CompiledFactory> {
  const r = await compile(stages);
  if (!r.ok) throw new Error(JSON.stringify(r.error, null, 2));
  return r.value;
}

const partitioned = (paths: [string[], string[]], extra: Record<string, unknown> = {}) => ({
  id: "generate",
  kind: "fanout",
  stage: branchStage,
  partitions: [
    { id: "first", paths: paths[0] },
    { id: "second", paths: paths[1] },
  ],
  integrate: {},
  ...extra,
});

/** A stage the review's probe guards on the merged change having files. */
const summarize = { ...branchStage, id: "summarize", when: "change.files_changed > 0" };

/** Each branch's change touches the paths given for its branch; the merge, `merge`'s. */
function describeBy(paths: Record<string, string[]>, merge?: ChangeStats | "unavailable") {
  return async (git: GitChange): Promise<ChangeStats | undefined> => {
    const branch = /\/(b[1-9][0-9]*)$/.exec(git.ref)?.[1];
    if (branch === undefined) return merge === "unavailable" ? undefined : merge;
    const p = paths[branch] ?? [`src/${branch}.ts`];
    return { paths: p, linesChanged: 3 * p.length, filesChanged: p.length };
  };
}

async function checked(t: Harness) {
  const replay = await t.checkLog();
  expect(replay.differing).toEqual([]);
  expect(replay.matches).toBe(true);
}

const skipped = (events: FactoryEvent[]) =>
  ofType(events, "stage.skipped").map((e) => [e.payload.stage.id, e.payload.reason]);

describe("R3a H7: a path belongs to one partition", () => {
  it("refuses identical and nested partitions at compile time, and compiles disjoint ones", async () => {
    for (const paths of [
      [["src/**"], ["src/**"]],
      [["src/**"], ["src/components/**"]],
      [["src"], ["src/components/button.ts"]],
      [["**/*.ts"], ["docs/**"]],
      [["{web,api}/**"], ["api/v2/**"]],
    ] as [string[], string[]][]) {
      const r = await compile([partitioned(paths)]);
      expect(r.ok, JSON.stringify(paths)).toBe(false);
      if (r.ok) continue;
      expect(r.error.map((e) => e.code)).toContain("partition-overlap");
      const overlap = r.error.find((e) => e.code === "partition-overlap");
      expect(overlap?.path).toBe("/spec/stages/0/partitions/1/paths/0");
    }
    // An invalid glob is reported as one, and compared with nothing.
    const many = `${"{a,b}".repeat(7)}/**`;
    const invalid = await compile([partitioned([[many], ["src/**"]])]);
    expect(invalid.ok ? [] : invalid.error.map((e) => e.code)).toEqual(["invalid-glob"]);
    for (const paths of [
      [["web/**"], ["api/**"]],
      [["src/a/**"], ["src/b/**"]],
      [["src/*.ts"], ["src/*.md"]],
      [["{web,app}/**"], ["api/**"]],
      [["docs"], ["docs-site/**"]],
    ] as [string[], string[]][])
      expect((await compile([partitioned(paths)])).ok, JSON.stringify(paths)).toBe(true);
  });

  it("says two globs may overlap unless it can prove they can't (ambiguity fails closed)", () => {
    expect(globsMayOverlap("src/**", "src/**")).toBe(true);
    expect(globsMayOverlap("src/**", "src/components/**")).toBe(true);
    expect(globsMayOverlap("src", "src/x.ts")).toBe(true);
    expect(globsMayOverlap("**", "anything/at/all")).toBe(true);
    expect(globsMayOverlap("src/*.ts", "src/*.md")).toBe(false);
    expect(globsMayOverlap("src/[a-m]*", "src/[n-z]*")).toBe(false);
    expect(globsMayOverlap("a/**/z", "b/**/z")).toBe(false);
    // A glob that matches a directory claims what is inside it: `a/z.ts/y.ts` is both's.
    expect(globsMayOverlap("a/**/z.ts", "a/**/y.ts")).toBe(true);
    expect(globsMayOverlap("a/*/z.ts", "a/*/y.ts")).toBe(false);
    expect(globsMayOverlap("a/*/z", "a/b/*")).toBe(true);
    // An escaped character can end a class range, as in the gates' matcher.
    expect(globsMayOverlap("[a-\\-]", "A")).toBe(true);
    expect(globsMayOverlap("[a-\\]]", "]")).toBe(true);
    expect(globsMayOverlap("[a-\\]]", "A")).toBe(false);
    expect(globsMayOverlap("[a-\\\\]", "\\")).toBe(true);
  });

  it("disqualifies a branch whose changed path another partition also owns, from a run pinned before the check", async () => {
    // The review's probe: `src/**` and `src/components/**`, both branches changing one file. A
    // configuration compiled before the compile-time check is rebuilt here by hand.
    const factory = await compiled([partitioned([["src/**"], ["web/**"]]), summarize]);
    const wf = factory.get(NAME);
    if (!wf) throw new Error("no workflow");
    const fan = wf.definition.spec.stages[0] as { partitions: { paths: string[] }[] };
    (fan.partitions[1] as { paths: string[] }).paths = ["src/components/**"];
    const { configDigest: _old, ...config } = wf;
    (wf as { configDigest: string }).configDigest = configDigestOf(config);
    const integrator = scriptedIntegrator();
    const shared = ["src/components/button.ts"];
    const t = await setup({
      factory,
      specsFrom: NAME,
      scheduler: { integrator },
      engine: { describeChange: describeBy({ b1: shared, b2: shared }) },
    });
    const runId = await t.submit({ workflow: NAME });
    await t.drain();
    const events = await t.events(runId);
    const completed = ofType(events, "fanout.branch_completed").map((e) => e.payload);
    expect(completed.map((c) => [c.branch, c.outcome, c.disqualifiedBy])).toEqual([
      ["b1", "disqualified", "partition_paths"],
      ["b2", "disqualified", "partition_paths"],
    ]);
    expect(completed[0]?.summary).toBe(
      "Changed src/components/button.ts, which partition second also owns.",
    );
    // Nothing was merged, and the run waits for a person.
    expect(integrator.requests).toHaveLength(0);
    expect(ofType(events, "fanout.integrated")).toHaveLength(0);
    expect((await t.view(runId)).current).toMatchObject({ kind: "blocked" });
    await checked(t);
  });

  it("still disqualifies a change outside every partition, and keeps disjoint changes", async () => {
    const factory = await compiled([partitioned([["web/**"], ["api/**"]])]);
    const run = async (paths: Record<string, string[]>) => {
      const integrator = scriptedIntegrator();
      const t = await setup({
        factory,
        specsFrom: NAME,
        scheduler: { integrator },
        engine: { describeChange: describeBy(paths, NO_FILES(1)) },
      });
      const runId = await t.submit({ workflow: NAME });
      await t.drain();
      return { t, runId, integrator };
    };
    const outside = await run({ b1: ["web/a.ts", "docs/readme.md"], b2: ["api/b.ts"] });
    const events = await outside.t.events(outside.runId);
    expect(
      ofType(events, "fanout.branch_completed").map((e) => [e.payload.branch, e.payload.outcome]),
    ).toEqual([
      ["b1", "disqualified"],
      ["b2", "candidate"],
    ]);
    expect(outside.integrator.requests).toHaveLength(0);
    await checked(outside.t);
    const disjoint = await run({ b1: ["web/a.ts"], b2: ["api/b.ts"] });
    expect(disjoint.integrator.requests).toHaveLength(1);
    expect((await disjoint.t.view(disjoint.runId)).status).toBe("succeeded");
    await checked(disjoint.t);
  });

  it("names, for each path, the partitions whose globs claim it", () => {
    const fan = partitioned([["src/**"], ["src/components/**"]]) as unknown as Parameters<
      typeof partitionClaims
    >[0];
    expect(partitionClaims(fan, ["src/components/x.ts", "src/y.ts", "docs/z.md"])).toEqual([
      { path: "src/components/x.ts", partitions: ["first", "second"] },
      { path: "src/y.ts", partitions: ["first"] },
      { path: "docs/z.md", partitions: [] },
    ]);
  });
});

const NO_FILES = (files: number): ChangeStats => ({
  paths: Array.from({ length: files }, (_, i) => `src/m${i}.ts`),
  linesChanged: 5 * files,
  filesChanged: files,
});

describe("R3a H8: a merge's statistics come before the run moves on", () => {
  const disjoint = partitioned([["web/**"], ["api/**"]]);
  const paths = { b1: ["web/app.ts"], b2: ["api/app.ts"] };

  async function merging(merge: ChangeStats | "unavailable", integrations?: IntegrateScript[]) {
    const factory = await compiled([disjoint, summarize]);
    const integrator = scriptedIntegrator(integrations);
    const t = await setup({
      factory,
      specsFrom: NAME,
      scheduler: { integrator },
      engine: { describeChange: describeBy(paths, merge) },
    });
    const runId = await t.submit({ workflow: NAME });
    await t.drain();
    return { t, runId, factory };
  }

  it("starts the guarded stage after a merge that changed files", async () => {
    const { t, runId } = await merging(NO_FILES(2));
    const events = await t.events(runId);
    expect(ofType(events, "fanout.integrated")[0]?.payload.outcome).toBe("merged");
    expect(skipped(events)).toEqual([]);
    expect(ofType(events, "stage.started").some((e) => e.payload.stage.id === "summarize")).toBe(
      true,
    );
    // The merge's size reached the risk rules too: its tier was classified from it.
    expect(ofType(events, "run.risk_classified").length).toBeGreaterThan(0);
    await checked(t);
  });

  it("skips the guarded stage after an empty merge", async () => {
    const { t, runId } = await merging(NO_FILES(0));
    const events = await t.events(runId);
    expect(skipped(events)).toEqual([["summarize", "when_false"]]);
    expect((await t.view(runId)).status).toBe("succeeded");
    await checked(t);
  });

  it("never takes a merge whose statistics couldn't be read for an empty one, and retries", async () => {
    const { t, runId } = await merging("unavailable");
    const events = await t.events(runId);
    expect(skipped(events)).toEqual([]);
    expect(ofType(events, "stage.started").some((e) => e.payload.stage.id === "summarize")).toBe(
      false,
    );
    const v = await t.view(runId);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "policy_denied",
      stage: { id: "summarize" },
    });
    const block = ofType(events, "run.status_changed").at(-1)?.payload;
    expect(block).toMatchObject({ to: "blocked", reason: "policy_denied" });
    expect(block?.detail).toContain("paths and size couldn't be read");
    // The risk rules failed closed on it.
    const risk = ofType(events, "run.risk_classified").at(-1)?.payload;
    expect(risk).toBeDefined();
    // Once the merge can be described, a retry decides the guard on its real size.
    t.engine.options.describeChange = describeBy(paths, NO_FILES(1));
    expect((await t.act(runId, { kind: "retry" }, requester)).ok).toBe(true);
    await t.drain();
    const after = await t.events(runId);
    expect(ofType(after, "stage.started").some((e) => e.payload.stage.id === "summarize")).toBe(
      true,
    );
    await checked(t);
  });

  it("decides a merge's answer the same with a warm cache and an empty one", async () => {
    const { t, runId } = await merging(NO_FILES(2), ["unavailable"]);
    const v = await t.view(runId);
    const timerId = v.fanout?.integration?.timer ?? "";
    const base = v.fanout?.branches[0]?.artifacts.change?.git;
    const git = {
      repo: base?.repo ?? "",
      ref: integrateRef(runId, "generate"),
      baseRef: base?.baseRef ?? "",
      baseSha: base?.baseCommit ?? "",
      headSha: "c".repeat(40),
    };
    const change = { name: "change", type: "git/change" as const, hash: gitChangeHash(git), git };
    const decide = (stats: unknown, cache: Map<string, ChangeStats>) =>
      decideRun(
        {
          type: "integrate_result",
          timerId,
          result: { ok: true, value: { outcome: "merged", change }, stats } as never,
        },
        v,
        `run:${runId}`,
        { kind: "system", component: "scheduler" },
        t.clock.now,
        { ...t.engine.deps, contents: { get: () => undefined, stats: (h) => cache.get(h) } },
      );
    const facts = (d: ReturnType<typeof decide>) =>
      "facts" in d ? d.facts.map((f) => [f.type, f.payload]) : d;
    const warm = new Map([[change.hash, NO_FILES(2)]]);
    // The statistics the answer carries decide it, whatever this process has cached.
    const carried = facts(decide(NO_FILES(2), new Map()));
    expect(facts(decide(NO_FILES(2), warm))).toEqual(carried);
    // The guarded agent stage waits for a worker: it wasn't skipped.
    const statuses = (carried as [string, Record<string, unknown>][]).filter(
      ([type]) => type === "run.status_changed",
    );
    expect(statuses.at(-1)?.[1]).toMatchObject({
      to: "queued",
      reason: "waiting_for_agent_slot",
      stage: { id: "summarize" },
    });
    expect((carried as [string][]).some(([type]) => type === "stage.skipped")).toBe(false);
    // Unknown statistics, said or missing with nothing cached, block the guard: never zero.
    for (const stats of [UNKNOWN_CHANGE, undefined]) {
      const answer = facts(decide(stats, new Map())) as [string, Record<string, unknown>][];
      expect(answer.some(([type]) => type === "stage.skipped")).toBe(false);
      expect(answer.filter(([type]) => type === "run.status_changed").at(-1)?.[1]).toMatchObject({
        to: "blocked",
        reason: "policy_denied",
        stage: { id: "summarize" },
      });
    }
  });

  it("reaches the same answer when the merge is decided by a fresh process with an empty cache", async () => {
    // The first merge couldn't run; a new engine on the same store, with nothing cached, merges.
    const first = await merging(NO_FILES(2), ["unavailable"]);
    const pending = (await first.t.view(first.runId)).fanout?.integration;
    expect(pending).toBeDefined();
    const integrator = scriptedIntegrator();
    const fresh = await setup({
      factory: first.factory,
      specsFrom: NAME,
      store: first.t.store,
      blobs: first.t.blobs,
      clock: first.t.clock,
      scheduler: { integrator },
      engine: { describeChange: describeBy(paths, NO_FILES(2)) },
    });
    first.t.clock.now += 30_000;
    await fresh.drain();
    expect(integrator.requests).toHaveLength(1);
    const events = await fresh.events(first.runId);
    expect(skipped(events)).toEqual([]);
    expect(ofType(events, "stage.started").some((e) => e.payload.stage.id === "summarize")).toBe(
      true,
    );
    await checked(fresh);
  });
});

describe("R3a M4: a person keeps one branch", () => {
  const human = (keep?: number) => ({
    id: "generate",
    kind: "fanout",
    stage: branchStage,
    width: 3,
    gates: ["tests"],
    select: { strategy: "human", ...(keep === undefined ? {} : { keep }) },
  });

  it("refuses `keep: 2` for a person's pick at compile time", async () => {
    const r = await compile([human(2)]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const e = r.error.find((x) => x.code === "select-keep");
    expect(e?.path).toBe("/spec/stages/0/select/keep");
    expect(e?.message).toContain("a person picks one branch");
    expect((await compile([human(1)])).ok).toBe(true);
  });

  it("offers the two eligible branches, not the disqualified one, and keeps the one picked", async () => {
    const factory = await compiled([human()]);
    const t = await setup({
      factory,
      specsFrom: NAME,
      gatesByStage: {
        "generate.b1": ["satisfied"],
        "generate.b2": [{ outcome: "failed", gate: "tests" }],
        "generate.b3": ["satisfied"],
      },
    });
    const runId = await t.submit({ workflow: NAME });
    await t.drain();
    const v = await t.view(runId);
    const q = v.current.kind === "question" ? v.current : undefined;
    expect(q?.options?.map((o) => o.split(":")[0])).toEqual(["b1", "b3"]);
    // A disqualified branch can't be picked.
    const wrong = await t.act(
      runId,
      { kind: "answer", questionId: q?.questionId ?? "", text: "b2" },
      requester,
    );
    expect(wrong).toMatchObject({ ok: false, error: { code: "invalid_decision" } });
    expect(
      (
        await t.act(
          runId,
          { kind: "answer", questionId: q?.questionId ?? "", text: "b3" },
          requester,
        )
      ).ok,
    ).toBe(true);
    await t.drain();
    const selected = ofType(await t.events(runId), "fanout.selected")[0]?.payload;
    expect(selected?.kept.map((k) => k.branch)).toEqual(["b3"]);
    expect(selected?.dropped).toEqual([
      { branch: "b1", reason: "not_selected" },
      { branch: "b2", reason: "disqualified" },
    ]);
    expect((await t.view(runId)).artifacts.change?.git?.branch).toBe(`factory/${runId}/b3`);
    await checked(t);
  });
});

describe("R3a L3: a selection judge chooses among the branches that passed their gates", () => {
  it("keeps the eligible branch the judge scores higher, and never a disqualified one", async () => {
    const judged = (result: "pass" | "fail", confidence: number): GateScript => ({
      outcome: "satisfied",
      judge: { judge: { result, confidence } },
    });
    const factory = await compiled([
      {
        id: "generate",
        kind: "fanout",
        stage: branchStage,
        width: 3,
        gates: ["tests"],
        select: { strategy: "judge", judge: "judge" },
      },
    ]);
    const t = await setup({
      factory,
      specsFrom: NAME,
      gatesByStage: {
        "generate.b1": [judged("pass", 0.55)],
        "generate.b2": [judged("pass", 0.92)],
        // The judge's best score, on a branch a mandatory gate failed: it isn't eligible.
        "generate.b3": [
          { outcome: "failed", gate: "tests", judge: { judge: { result: "pass", confidence: 1 } } },
        ],
      },
    });
    const runId = await t.submit({ workflow: NAME });
    await t.drain();
    const events = await t.events(runId);
    const selected = ofType(events, "fanout.selected")[0]?.payload;
    expect(selected?.kept.map((k) => k.branch)).toEqual(["b2"]);
    expect(selected?.dropped).toEqual([
      { branch: "b1", reason: "not_selected" },
      { branch: "b3", reason: "disqualified" },
    ]);
    // The ranking is the choice: nobody is asked, and the kept branch's change is the run's.
    expect(ofType(events, "run.input_requested")).toHaveLength(0);
    const v = await t.view(runId);
    expect(v.artifacts.change?.git?.branch).toBe(`factory/${runId}/b2`);
    expect(v.status).toBe("succeeded");
    await checked(t);
  });
});
