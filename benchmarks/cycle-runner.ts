import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";

type Row = Record<string, any>;
type Files = Record<string, string>;
type Task = {
  baseSha: string;
  input: {
    files: Files;
    title: string;
    body: string;
    projectRules: string;
    editRules: string;
    allowedPaths: string[];
    protectedPaths: string[];
  };
  fixture: { base: Files; public: string };
};
type Edit = { path: string; before: string | null; after: string };
type Check = { code: string; pass: number; tests: number };
type Evaluation = {
  reason: string;
  diagnosis: string;
  diff: string;
  run?: {
    formatted: Files;
    acceptance?: Check;
    regression?: Check;
    authored?: unknown;
  };
};
export type CycleAdapter = {
  problem: (id: string) => Task;
  evaluate: (task: Task, edits: Edit[]) => Evaluation;
  hash: (diff: string) => string;
  safeUsage: (value: unknown) => Row | null;
  price: (model: string, usage: Row | null, complete: boolean) => number | null;
  image: string;
  requirement: (id: string) => string | undefined;
};
export function clean(data: unknown) {
  const text = JSON.stringify(data).normalize("NFKC");
  if (
    (process.env.OPENAI_API_KEY && text.includes(process.env.OPENAI_API_KEY)) ||
    /(?:sk-[\w-]{16,}|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(
      text,
    )
  )
    throw new Error("restricted");
}
// Match key-like patterns only on plaintext. Encrypted reasoning is opaque provider
// data echoed to the same endpoint. Always scan the entire wire body for the actual key.
export function checkWire(body: Row) {
  const key = process.env.OPENAI_API_KEY;
  if (key && JSON.stringify(body).includes(key)) throw Error("restricted");
  clean({
    ...body,
    input: body.input.map((item: Row) => {
      if (item.type !== "reasoning") return item;
      const { encrypted_content, ...rest } = item;
      return rest;
    }),
  });
}

import type { Config } from "./core.ts";
export type Seed = { edits: Row[]; review: Row; diff?: string };
export async function runCycle(
  id: string,
  profile: string,
  request: typeof fetch,
  seed: Seed | undefined,
  load: (name: string) => Promise<Row>,
  limits: Row,
  features: Config["features"] | undefined,
  adapter: CycleAdapter,
) {
  assert(
    !features?.boundary || features.boundary === "off",
    "use the recorded engine for retired checks",
  );
  const { problem, evaluate, hash, safeUsage, price, image } = adapter;
  const requirement = adapter.requirement(id);
  const { Development } = await load("development");
  const { profileFor, assignment, activeSteps } = await load("model/profile");
  const { chargeRepair, proof, Halt } = await load("policy");
  const { editDiagnostics } = await load("model/result-error");
  const { docker } = await load("workspace");
  const p = problem(id),
    input = p.input,
    base = p.fixture.base;
  const models = profileFor({ modelProfile: profile }, "codex");
  assert.equal(models.profile, profile);
  const s: Row = { developer: "codex", models, counts: {}, base: p.baseSha };
  const routes = Object.fromEntries(
    activeSteps(models).map((step: string) => [
      step,
      assignment(s, step).model,
    ]),
  );
  const config = {
    limits,
    allow: input.allowedPaths,
    protect: input.protectedPaths,
    reviewReadOnly: input.protectedPaths,
    edits: { existingOnly: Object.keys(base) },
    image,
    // The isolated formatter uses the Prettier API. Summarize its verified width only.
    format: {
      name: "format",
      command: 'prettier --write --print-width 100 "$@"',
    },
    checks: [{ name: "public", command: ["public", "candidate"] }],
    ci: { jobs: ["regression"] },
  };
  const dir = mkdtempSync(join(tmpdir(), "cycle67-"));
  const write = (d: string, path: string, text: string) => {
    mkdirSync(dirname(join(d, path)), { recursive: true });
    writeFileSync(join(d, path), text);
  };
  const read = (d: string, path: string) => readFileSync(join(d, path), "utf8");
  const versions = new Map<string, ReturnType<typeof evaluate>>();
  const history: Row[] = [],
    turns: Row[] = [];
  let check: ReturnType<typeof evaluate> | undefined;
  let mismatch = false;
  const refused = new Set<string>();
  let unsent = 0;
  let calls = 0,
    reason = "infrastructure",
    approved = false;
  let start = performance.now();
  let diagnosis: Row | undefined;
  let stage = "setup";
  let restored = !seed;
  try {
    for (const [path, text] of Object.entries(input.files))
      write(dir, path, text);
    write(dir, "AGENTS.md", input.projectRules);
    const issue = {
      title: input.title,
      body:
        input.body +
        "\n" +
        input.editRules +
        "\n공개 검사 파일 public.test.mjs의 내용은 다음과 같습니다.\n" +
        p.fixture.public,
    };
    const ctx = {
      s,
      config,
      rt: { key: randomBytes(32).toString("hex") },
      guard: async () => issue,
      save: async () => {},
      mark: async () => {},
      pull: async () => ({ state: "open", draft: false }),
    };
    const filesAt = (ref: string) => {
      if (ref === p.baseSha) return base;
      const run = versions.get(ref)?.run;
      assert(run);
      return { ...base, ...run.formatted };
    };
    function delta(from: string, to: string) {
      if (from === to) return "";
      if (from === p.baseSha) return versions.get(to)!.diff;
      const tmp = mkdtempSync(join(tmpdir(), "delta67-"));
      try {
        for (const [side, ref] of [
          ["a", from],
          ["b", to],
        ])
          for (const [path, value] of Object.entries(filesAt(ref)))
            write(join(tmp, side), path, value);
        try {
          execFileSync(
            "git",
            [
              "diff",
              "--no-index",
              "--no-ext-diff",
              "--no-textconv",
              "--no-prefix",
              "--",
              "a",
              "b",
            ],
            { cwd: tmp, stdio: "pipe" },
          );
          return "";
        } catch (err) {
          const result = err as { status: number; stdout: Buffer };
          if (result.status !== 1) throw err;
          return result.stdout.toString();
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    const work = {
      git(args: string[]) {
        if (args[0] === "diff") {
          assert.deepEqual(args.slice(1, 4), [
            "--no-renames",
            "--name-only",
            "-z",
          ]);
          const a = filesAt(args[4]),
            b = filesAt(args[5]);
          return input.allowedPaths
            .filter((path) => a[path] !== b[path])
            .join("\0");
        }
        assert(args[0] === "ls-tree" || args[0] === "ls-files");
        const path = args.at(-1)!.replace(/^:\(literal\)/, "");
        const files = filesAt(
          args[0] === "ls-tree" ? args[2] : (s.head ?? s.base),
        );
        return Object.hasOwn(files, path) ? "100644 blob" : "";
      },
      dir,
      withBaseline: (ref: string, fn: (d: string) => unknown) => {
        if (ref === s.base) return fn(dir);
        const old = mkdtempSync(join(tmpdir(), "bench-old-"));
        try {
          for (const [path, text] of Object.entries(filesAt(ref)))
            write(old, path, text);
          return fn(old);
        } finally {
          rmSync(old, { recursive: true, force: true });
        }
      },
      reviewText: (ref: string, path: string) =>
        path === "public.test.mjs" ? p.fixture.public : filesAt(ref)[path],
      tree: () => {
        assert(check?.run);
        const key = hash(check.diff);
        versions.set(key, check);
        return key;
      },
      diff: delta,
      checkout: (head: string) => {
        const files = filesAt(head);
        for (const path of input.allowedPaths) {
          if (Object.hasOwn(files, path)) write(dir, path, files[path]);
          else rmSync(join(dir, path), { force: true });
        }
      },
    };
    // Re-evaluate the entire candidate against the original fixture even on incremental repairs.
    let formattedDir: string | undefined;
    function editsAt(d: string) {
      return input.allowedPaths.flatMap((path) => {
        if (!existsSync(join(d, path))) return [];
        const after = read(d, path);
        return after === base[path]
          ? []
          : [{ path, before: base[path] ?? null, after }];
      });
    }
    function runner(
      d: string,
      _image: string,
      _stage: unknown,
      changed: string[],
      format: boolean,
      probe = false,
    ) {
      if (probe) return docker(d, _image, _stage, changed, false, true);
      if (d === dir) return { ok: true }; // fixture baseline verified in prepare
      if (format) {
        formattedDir = d;
        const edits = editsAt(d);
        clean(edits);
        check = evaluate(p, edits);
        history.push({ phase: "validation", result: check.reason });
        if (["format", "unsupported", "anchor"].includes(check.reason))
          return { ok: false, diagnosis: check.diagnosis };
        if (
          !check.run ||
          ![
            "success",
            "public",
            "authored",
            "acceptance",
            "regression",
          ].includes(check.reason)
        )
          throw new Halt(check.reason, "validation");
        for (const path of changed)
          write(d, path, check.run.formatted[path] ?? base[path]);
        return { ok: true };
      }
      // Replay runs on a distinct overlay and must never inherit the current result.
      if (features && d !== formattedDir) {
        const previous = evaluate(p, editsAt(d));
        return {
          ok: ["success", "acceptance", "regression"].includes(previous.reason),
        };
      }
      assert(check);
      return {
        ok: !["public", "authored"].includes(check.reason),
        diagnosis: check.diagnosis,
      };
    }
    const dev = new Development(ctx, {
      snapshot: () => work,
      runner,
      request: async (url: string, init: RequestInit) => {
        if (mismatch) throw new Halt("model_unconfirmed", "model");
        const body = JSON.parse(String(init.body));
        if (features)
          assert(
            Buffer.byteLength(JSON.stringify(body.input)) <= limits.inputBytes,
          );
        assert.equal(url, "https://api.openai.com/v1/responses");
        assert.equal(init.method, "POST");
        assert.equal(body.store, false);
        assert.equal(body.max_output_tokens, limits.outputTokens);
        assert(
          activeSteps(models).some(
            (step: string) => assignment(s, step).model === body.model,
          ),
        );
        try {
          checkWire(body);
        } catch (err) {
          refused.add(body.model);
          throw err;
        }
        assert(++calls <= limits.requests);
        return request(url, { ...init, redirect: "error" });
      },
    });
    // No model logs or GitHub writes. Retain only billing counters and approved candidate evidence.
    dev.usage.blocked = () => {};
    dev.usage.record = (row: Row) => {
      const {
        step,
        requestedModel,
        responseModel,
        elapsedMs,
        complete,
        httpStatus,
      } = row;
      if (
        !complete &&
        httpStatus === undefined &&
        refused.delete(requestedModel)
      ) {
        unsent++;
        return;
      }
      const usage = safeUsage(row.usage);
      const match =
        assignment(s, step).model === requestedModel &&
        responseModel?.replace(/-\d{4}-\d{2}-\d{2}$/, "") === requestedModel;
      turns.push({
        step,
        correction: row.inputBudget?.correction === true,
        revisionReads: row.inputBudget?.tools?.read_revision_diff?.calls ?? 0,
        requestedModel,
        responseModel,
        elapsedMs,
        complete,
        httpStatus,
        usage,
        usd: match ? price(requestedModel, usage, complete) : null,
      });
      if (complete && !match) mismatch = true;
    };
    dev.publish = async (tree: string) => {
      s.head = tree;
      s.validated = proof(s.base, tree);
      s.formatProof = { scope: s.validated, run: dev.formatRun };
      history.push({ phase: "candidate", diff: versions.get(tree)!.diff });
    };
    const ask = dev.ask.bind(dev);
    dev.ask = async (phase: string, extra: unknown, step = phase) => {
      stage = step;
      if (seed && !restored) {
        if (step === "development")
          return {
            status: "completed",
            title: "✨ 검증: 기존 후보 복원",
            summary: "복원",
            reasonDetailCode: "none",
            edits: seed.edits,
          };
        assert.equal(step, "review");
        const original = versions.get(s.head)!;
        if (seed.diff !== undefined) {
          assert.equal(original.diff, seed.diff);
          assert.equal(original.reason, "success");
        } else assert.equal(original.reason, "regression");
        restored = true;
        history.push({ phase: "restored", findings: seed.review.findings });
        start = performance.now();
        return seed.review;
      }
      const result = await ask(phase, extra, step);
      if (mismatch) throw new Halt("model_unconfirmed", "model");
      clean(result);
      if (result.edits?.some((e: Row) => e.after === null))
        throw new Halt("policy", "deletion");
      history.push(
        phase === "review"
          ? { phase, verdict: result.verdict, findings: result.findings }
          : { phase: step, status: result.status },
      );
      return result;
    };
    await dev.develop("development");
    for (;;) {
      await dev.review();
      assert(s.reviewed && s.reviewed === proof(s.base, s.head));
      const run = versions.get(s.head)!.run!;
      assert(run.regression && run.acceptance);
      history.push({ phase: "ci", result: run.regression });
      if (run.regression.code === "pass") {
        approved = true;
        reason = run.acceptance.code === "pass" ? "success" : "acceptance";
        break;
      }
      if (
        requirement !== undefined &&
        features?.ci === "approved" &&
        !s.ciGrant
      ) {
        const { grant } = await load("repair-context");
        s.pullNumber = 1;
        s.issue = 7;
        s.counts.manual_ci = 1;
        s.ciGrant = grant(ctx.rt.key, s, "fixture-owner", {
          issue: 7,
          pr: 1,
          base: s.base,
          head: s.head,
          source: "fixture",
          requirement,
        });
      }
      if (
        requirement !== undefined &&
        !features &&
        !issue.body.includes(requirement)
      )
        issue.body += "\n" + requirement;
      chargeRepair(s, limits, "ci");
      s.lastRepair = { phase: "ci", reason: "regression", result: "pending" };
      await dev.develop("ci_repair", {
        job: "regression",
        ...(requirement !== undefined ? { requirement } : {}),
        code: run.regression.code,
        pass: run.regression.pass,
        tests: run.regression.tests,
      });
    }
  } catch (error) {
    if (error instanceof Halt) {
      const d = error as Row;
      diagnosis = {
        stage,
        detail: d.reasonDetailCode,
        resultError: d.resultError,
        editDiagnostics: editDiagnostics(d.editDiagnostics),
        submissions: d.progress?.submissions,
        edits: d.progress?.edits,
      };
    }
    if (error instanceof Error && error.message === "restricted")
      reason = "restricted";
    else if (error instanceof Halt) reason = (error as { code: string }).code;
    else if (!process.env.GITHUB_ACTIONS) throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (unsent) reason = "restricted_before_send";
  const last = versions.get(s.head),
    run = last?.run;
  const card = {
    id,
    reason,
    diagnosis,
    approved,
    success: approved && reason === "success",
    diff: last?.diff ?? "",
    history,
    acceptance: run?.acceptance,
    regression: run?.regression,
    authored: run?.authored,
  };
  const usd =
    calls && calls === turns.length && turns.every((t) => t.usd !== null)
      ? Number(turns.reduce((n, t) => n + t.usd, 0).toFixed(9))
      : null;
  return {
    card,
    profile,
    unsent,
    routes,
    escalation: s.escalation,
    counts: s.counts,
    turns,
    calls,
    usd,
    ms: Math.round(performance.now() - start),
  };
}
