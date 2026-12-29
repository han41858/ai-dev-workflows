// No provider transport. Keep owner files in a private directory outside the checkout.
import assert from "node:assert/strict";
import { readFileSync, lstatSync, existsSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  changes,
  compile,
  journal,
  recorded,
  writeOnce,
  privateDir,
  type Config,
} from "./core.ts";
import type { MockAdapter } from "./adapter.ts";
import { metrics, paired } from "./metrics.ts";

export async function benchmarkCLI(adapter: MockAdapter, args: string[]) {
  const [op, file, root, other] = args;
  const prepare = (c: Config) => compile(c, adapter.material(c));
  const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const output = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  assert(
    ["plan", "mock", "cards", "lock", "reveal", "compare"].includes(op),
    "plan | mock | cards | lock | reveal | compare",
  );
  const c = json(file) as Config;
  if (op === "plan") {
    const { slots, ...summary } = prepare(c);
    output({ ...summary, sessions: slots.length });
    return;
  }
  assert(root, "private directory required");
  privateDir(root);
  const repo = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
  assert(
    !(realpathSync(root) + sep).startsWith(repo + sep),
    "use private directory outside repository",
  );
  const keyPath = join(root, "mock-key");
  if (op === "mock" && !existsSync(keyPath))
    writeOnce(keyPath, randomBytes(32).toString("hex"));
  assert(lstatSync(keyPath).isFile() && !(lstatSync(keyPath).mode & 0o077));
  const key = Buffer.from(json(keyPath), "hex");
  const plan = op === "mock" ? prepare(c) : recorded(root, c, key);
  if (op === "lock")
    assert.equal(
      prepare(c).hash,
      plan.hash,
      "reopen original scoring revision",
    );
  const j = journal(root, plan, key);
  if (op === "mock") {
    await j.run((slot) => adapter.simulate(c, slot));
    output({ mode: "mock", hash: plan.hash, cards: j.anonymous().length });
  } else if (op === "cards") {
    output(j.anonymous());
  } else if (op === "lock") {
    const votes =
      other === "--mock-votes"
        ? Object.fromEntries(
            j.anonymous().map(({ label }) => [label, adapter.vote(c)]),
          )
        : json(other);
    const digest = j.lock(votes, adapter.score(c));
    output({ mode: "mock", digest });
  } else {
    const rows = j.reveal(j.committed());
    if (op === "reveal")
      output({ mode: "mock", plan, rows, summary: metrics(rows) });
    else {
      const prior = recorded(root, json(other), key);
      const diff = changes(prior, plan);
      const past = journal(root, prior, key);
      const old = past.reveal(past.committed());
      const comparable =
        diff.every((k) => k === "features") &&
        c.features.boundary !== "off" &&
        prior.config.features.boundary === "off" &&
        c.features.progressRepairs === prior.config.features.progressRepairs &&
        c.features.ci === prior.config.features.ci;
      output({
        mode: "mock",
        changes: diff,
        conditions: {
          before: {
            hash: prior.hash,
            material: prior.material,
            config: prior.config,
          },
          after: {
            hash: plan.hash,
            material: plan.material,
            config: plan.config,
          },
        },
        before: metrics(old),
        after: metrics(rows),
        boundaryDelta: comparable ? paired(old, rows) : null,
      });
    }
  }
}
