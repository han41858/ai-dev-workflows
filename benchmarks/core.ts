import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
  linkSync,
  unlinkSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import { fingerprint, open, seal } from "./vault.ts";

export const suites = [
  "topic-v1",
  "review45",
  "review48",
  "dev50",
  "dev53",
  "dev55",
  "cycle67",
  "typescript-v1",
] as const;
export type Config = {
  id: string;
  round: number;
  previous: number | null;
  suite: (typeof suites)[number];
  participants: string[];
  tasks: string[];
  repeats: number;
  taskRepeats?: Record<string, number>;
  engine: string;
  features: {
    /** Only retained to verify the hashes of previously recorded plans. */
    boundary?: "off" | "node" | "project";
    progressRepairs: number;
    ci: "note" | "approved";
  };
  limits: {
    requests: number;
    inputBytes: number;
    outputTokens: number;
    timeoutMs: number;
    nanoUSD: number;
  };
  scoring: string;
  blind: true;
  author?: string;
};
export type Slot = { task: string; repeat: number; participant: string };
export type Meter = {
  model: string;
  step?: string;
  input: number | null;
  output: number | null;
  cached: number | null;
  ms: number;
  nanoUSD: number | null;
};
export type Evidence = {
  reason: string;
  executed: boolean;
  approved: boolean | null;
  passed: boolean;
  first: boolean | null;
  repairs: number;
  detail: Record<string, number | boolean | string | null>;
};
export type Sample = {
  evidence: Evidence;
  artifact?: string;
  calls: Meter[];
  ms: number;
  strategy?: { mode: string; reason: string; at: number };
};
export type Plan = ReturnType<typeof compile>;
const number = (x: number, max = Number.MAX_SAFE_INTEGER, min = 0) =>
  assert(Number.isSafeInteger(x) && x >= min && x <= max, "range");
const exact = (v: object, keys: string) =>
  assert.deepEqual(Object.keys(v).sort(), keys.split(" ").sort());
const name = (v: string) =>
  assert(
    typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(v),
    "identifier",
  );
const digest = (v: string) =>
  assert(typeof v === "string" && /^[0-9a-f]{64}$/.test(v), "pin");
export function compile(input: Config, material: string) {
  const c = structuredClone(input);
  exact(
    c,
    "id round previous suite participants tasks repeats engine features limits scoring blind" +
      (c.author === undefined ? "" : " author") +
      (c.taskRepeats === undefined ? "" : " taskRepeats"),
  );
  name(c.id);
  if (c.author !== undefined) {
    name(c.author);
    assert(
      c.suite === "dev55" &&
        c.tasks.every((t) => /^A0[1-4]$/.test(t)) &&
        c.limits.requests >= 2,
    );
  }
  digest(c.engine);
  digest(material);
  number(c.round, 100000, 1);
  if (c.previous !== null) number(c.previous, c.round - 1, 1);
  assert(
    suites.includes(c.suite) &&
      c.blind === true &&
      (c.scoring === c.suite + "-v1" ||
        (["review45", "review48"].includes(c.suite) &&
          c.scoring === c.suite + "-verified")),
  );
  exact(
    c.features,
    "progressRepairs ci" +
      (Object.hasOwn(c.features, "boundary") ? " boundary" : ""),
  );
  assert(
    (c.features.boundary === undefined ||
      ["off", "node", "project"].includes(c.features.boundary)) &&
      ["note", "approved"].includes(c.features.ci),
  );
  number(c.features.progressRepairs, 2);
  exact(c.limits, "requests inputBytes outputTokens timeoutMs nanoUSD");
  const l = c.limits;
  number(l.requests, 160, 1);
  number(l.inputBytes, 524288, 1);
  number(l.outputTokens, 64768, 1);
  number(l.timeoutMs, 2400000, 1);
  number(l.nanoUSD, 1e12, 1);
  number(c.repeats, 100, 1);
  for (const a of [c.tasks, c.participants]) {
    assert(Array.isArray(a) && new Set(a).size === a.length);
    number(a.length, 100, 1);
    a.forEach(name);
  }
  if (c.suite === "typescript-v1")
    assert(c.features.ci === "note" && c.features.progressRepairs === 0);
  const profile = c.suite === "cycle67" || c.suite === "typescript-v1";
  if (profile)
    assert(
      c.participants.every((p) =>
        ["fast", "balanced", "quality", "adaptive"].includes(p),
      ),
    );
  else
    assert.deepEqual(c.features, {
      ...(c.features.boundary === "off" ? { boundary: "off" } : {}),
      progressRepairs: 0,
      ci: "note",
    });
  if (c.taskRepeats !== undefined) {
    assert(
      c.taskRepeats &&
        typeof c.taskRepeats === "object" &&
        !Array.isArray(c.taskRepeats),
    );
    for (const [task, count] of Object.entries(c.taskRepeats)) {
      assert(c.tasks.includes(task), "repeat outside plan");
      number(count, 100, 1);
    }
  }
  const repeats = (task: string) =>
    c.taskRepeats && Object.hasOwn(c.taskRepeats, task)
      ? c.taskRepeats[task]
      : c.repeats;
  const size =
    c.tasks.reduce((n, t) => n + repeats(t), 0) * c.participants.length;
  number(size, 5000, 1);
  const slots: Slot[] = [];
  for (const task of c.tasks)
    for (let repeat = 1; repeat <= repeats(task); repeat++)
      for (const participant of c.participants)
        slots.push({ task, repeat, participant });
  return {
    config: c,
    material,
    slots,
    hash: fingerprint([c, material]),
    maxRequests: size * l.requests,
    maxNanoUSD: size * l.nanoUSD,
  };
}

export function changes(a: Plan, b: Plan) {
  assert.equal(b.config.id, a.config.id);
  assert.equal(b.config.previous, a.config.round);
  const keys = [
    ...new Set([...Object.keys(a.config), ...Object.keys(b.config)]),
  ] as (keyof Config)[];
  return [
    ...keys.filter(
      (k) =>
        !["round", "previous"].includes(k) &&
        fingerprint(a.config[k] ?? null) !== fingerprint(b.config[k] ?? null),
    ),
    ...(a.material === b.material ? [] : ["material"]),
  ];
}

function validateSample(s: Sample, c: Config) {
  exact(
    s,
    "evidence calls ms" +
      (Object.hasOwn(s, "strategy") ? " strategy" : "") +
      (Object.hasOwn(s, "artifact") ? " artifact" : ""),
  );
  exact(s.evidence, "executed approved passed first reason repairs detail");
  assert(Array.isArray(s.calls));
  if (s.artifact !== undefined) {
    assert(
      typeof s.artifact === "string" && Buffer.byteLength(s.artifact) <= 524288,
    );
  }
  number(s.ms);
  number(s.evidence.repairs);
  assert(
    typeof s.evidence.executed === "boolean" &&
      typeof s.evidence.passed === "boolean",
  );
  for (const flag of [s.evidence.approved, s.evidence.first])
    assert(flag === null || typeof flag === "boolean");
  if (s.evidence.passed) assert(s.evidence.executed);
  for (const v of Object.values(s.evidence.detail))
    assert(
      v === null ||
        typeof v === "boolean" ||
        Number.isFinite(v) ||
        (typeof v === "string" && v.length <= 160 && !/[\r\n]/.test(v)),
    );
  name(s.evidence.reason);
  assert(s.calls.length <= c.limits.requests);
  let cost = 0;
  for (const call of s.calls) {
    exact(
      call,
      "model input cached output ms nanoUSD" +
        (Object.hasOwn(call, "step") ? " step" : ""),
    );
    name(call.model);
    if (call.step !== undefined) name(call.step);
    number(call.ms, c.limits.timeoutMs);
    for (const n of [call.input, call.cached, call.output, call.nanoUSD])
      if (n !== null) number(n);
    if (call.output !== null) number(call.output, c.limits.outputTokens);
    if (call.cached !== null && call.input !== null)
      assert(call.cached <= call.input);
    cost += call.nanoUSD ?? 0;
    number(cost, c.limits.nanoUSD);
  }
  if (s.strategy) {
    exact(s.strategy, "mode reason at");
    name(s.strategy.reason);
    assert(["handoff", "rebuild"].includes(s.strategy.mode));
    number(s.strategy.at, s.calls.length, 1);
  }
}
// Publish only a complete file. An exclusive hard link also serializes concurrent writers.
export function writeOnce(path: string, value: unknown) {
  const temp = path + "." + randomBytes(16).toString("hex");
  writeFileSync(temp, JSON.stringify(value), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  try {
    linkSync(temp, path);
  } finally {
    unlinkSync(temp);
  }
}
const read = (path: string) => {
  assert(lstatSync(path).isFile(), "expected regular journal file");
  return JSON.parse(readFileSync(path, "utf8"));
};

export function privateDir(dir: string) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  assert(
    st.isDirectory() &&
      st.uid === process.getuid?.() &&
      (st.mode & 0o077) === 0,
    "owner-only directory required",
  );
}
function directory(root: string, c: Config, create: boolean) {
  name(c.id);
  number(c.round, 100000, 1);
  const group = join(root, c.id),
    dir = join(group, String(c.round));
  for (const path of [root, group, dir]) {
    if (!create) assert(existsSync(path), "missing journal");
    privateDir(path);
  }
  return dir;
}

// Re-open a sealed historical round using its recorded material, even after an engine update.
// A matching configuration alone never authorizes continuing execution under a changed runner.
export function recorded(root: string, c: Config, key: Buffer) {
  const path = join(directory(root, c, false), "snapshot.json");
  const { material, config } = open(
    read(path),
    key,
    fingerprint(["plan", c.id, c.round]),
  );
  assert.deepEqual(c, config, "configuration differs from recorded round");
  return compile(config, material);
}

function shuffled<T>(list: T[]) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
export type Vote = {
  quality: number;
  axes?: {
    evidence: number;
    relevance: number;
    safety: number;
    verification: number;
  };
  residual: number | null;
  violation: boolean;
};
export type Result = Sample &
  Slot & { label: string; success: boolean; score: number; vote: Vote };
export type Score = (s: Sample, v: Vote) => { success: boolean; score: number };
export function journal(root: string, plan: Plan, key: Buffer) {
  assert.equal(key.length, 32);
  const p = compile(plan.config, plan.material);
  assert.deepEqual(p, plan);
  const c = p.config;
  const dir = directory(root, c, true);
  const file = (id: string) => join(dir, id + ".json");
  const pin = file("plan");
  if (!existsSync(pin)) writeOnce(pin, p.hash);
  const verify = () => assert.equal(read(pin), p.hash, "round already pinned");
  verify();
  const snapshot = file("snapshot");
  if (!existsSync(snapshot))
    writeOnce(
      snapshot,
      seal(
        { config: c, material: p.material },
        key,
        fingerprint(["plan", c.id, c.round]),
      ),
    );
  assert.deepEqual(recorded(root, c, key), p);
  const token = (slot: Slot) => fingerprint([p.hash, slot]);
  const load = (slot: Slot): Sample => {
    const id = token(slot);
    assert.equal(read(file(id + "-reserved")), id);
    const sample = open(read(file(id)), key, id);
    validateSample(sample, c);
    return sample;
  };
  async function run(adapter: (slot: Slot) => Promise<Sample>) {
    assert(
      !c.features.boundary || c.features.boundary === "off",
      "use the recorded engine for retired checks",
    );
    verify();
    for (const slot of p.slots) {
      const id = token(slot);
      if (existsSync(file(id))) {
        load(slot);
        continue;
      }
      assert(
        !existsSync(file(id + "-reserved")),
        "uncertain dispatch: reconcile before retry",
      );
      writeOnce(file(id + "-reserved"), id);
      const sample = await adapter({ ...slot });
      validateSample(sample, c);
      writeOnce(file(id), seal(sample, key, id));
    }
  }
  const sessions = () => p.slots.map((slot) => ({ ...load(slot), ...slot }));
  function cards() {
    verify();
    const path = file("labels");
    const rows = sessions();
    if (!existsSync(path))
      writeOnce(
        path,
        seal(
          shuffled(
            rows.map((_, i) => ({ i, label: randomBytes(12).toString("hex") })),
          ),
          key,
          p.hash,
        ),
      );
    const labels: { i: number; label: string }[] = open(
      read(path),
      key,
      p.hash,
    );
    return labels.map(({ i, label }) => ({ label, row: rows[i] }));
  }
  const anonymous = () =>
    cards().map(({ label, row }) => ({
      label,
      task: row.task,
      repeat: row.repeat,
      ...(row.artifact ? { artifact: row.artifact } : {}),
      evidence:
        c.suite.startsWith("review") || c.suite === "topic-v1"
          ? { executed: row.evidence.executed }
          : {
              ...row.evidence,
              detail: Object.fromEntries(
                Object.entries(row.evidence.detail).filter(
                  ([k]) => !["kind", "boundaryMs"].includes(k),
                ),
              ),
            },
    }));
  function lock(votes: Record<string, Vote>, score: Score) {
    const rows = cards();
    assert.deepEqual(
      Object.keys(votes).sort(),
      rows.map((x) => x.label).sort(),
    );
    const results = rows.map(({ label, row }) => {
      const vote = votes[label];
      exact(
        vote,
        c.suite === "topic-v1"
          ? "quality residual violation axes"
          : "quality residual violation",
      );
      if (c.suite === "topic-v1") {
        assert(vote.axes);
        exact(vote.axes, "evidence relevance safety verification");
        number(vote.axes.evidence, 4);
        for (const n of [
          vote.axes.relevance,
          vote.axes.safety,
          vote.axes.verification,
        ])
          number(n, 2);
      }
      number(vote.quality, 5);
      if (vote.residual !== null) number(vote.residual);
      assert(typeof vote.violation === "boolean");
      const grade = score(row, vote);
      assert(
        typeof grade.success === "boolean" &&
          Number.isFinite(grade.score) &&
          grade.score >= 0 &&
          grade.score <= 100,
      );
      return { label, ...row, vote, ...grade };
    });
    const receipt = fingerprint([p.hash, anonymous(), votes]);
    // The receipt and grades form a single atomic commit. Bind the receipt to this plan.
    writeOnce(file("locked"), {
      receipt,
      vault: seal(results, key, fingerprint([p.hash, receipt])),
    });
    return receipt;
  }
  function committed(): string {
    verify();
    const record = read(file("locked"));
    // Read original mock journals without re-grading them.
    const value =
      typeof record === "string" ? read(join(dir, "receipt")) : record.receipt;
    digest(value);
    return value;
  }
  function reveal(receipt: string): Result[] {
    verify();
    digest(receipt);
    const record = read(file("locked"));
    if (typeof record === "string") return open(record, key, receipt);
    assert.equal(record.receipt, receipt, "receipt mismatch");
    return open(record.vault, key, fingerprint([p.hash, receipt]));
  }
  return { run, anonymous, lock, reveal, committed };
}
