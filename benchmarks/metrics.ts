import assert from "node:assert/strict";
import type { Result, Meter } from "./core.ts";
function reviewComponents(
  n: number,
  required: number,
  found: number,
  normal: number,
  approvedClean: number,
  correct: number,
  evidence: number,
  fix: number,
  valid: number,
) {
  assert(n > 0);
  return {
    detection: componentRatio(35 * found, required),
    clean: componentRatio(25 * approvedClean, normal),
    verdict: (15 * correct) / n,
    evidence: (10 * evidence) / n,
    fix: (10 * fix) / n,
    stability: (5 * valid) / n,
  };
}

const componentRatio = (value: number, count: number) =>
  count ? value / count : null;

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
function rate(n: number, d: number) {
  return { n, d, rate: d ? n / d : null };
}
const amount = (ns: (number | null)[]) => {
  const valid = ns.filter((n) => n !== null);
  return {
    known: valid.length,
    total: valid.length === ns.length ? sum(valid) : null,
    partial: sum(valid),
  };
};
export const cost = (r: Result) => amount(r.calls.map((c) => c.nanoUSD)).total;
function meters(calls: Meter[]) {
  return {
    requests: calls.length,
    ms: sum(calls.map((c) => c.ms)),
    nanoUSD: amount(calls.map((c) => c.nanoUSD)),
    input: amount(calls.map((c) => c.input)),
    output: amount(calls.map((c) => c.output)),
    cached: amount(calls.map((c) => c.cached)),
  };
}
export function metrics(rows: Result[]) {
  const byModel = Map.groupBy(
    rows.flatMap((r) => r.calls),
    (t) => t.model,
  );
  const byParticipant = Map.groupBy(rows, (r) => r.participant);
  return {
    models: Object.fromEntries(
      [...byModel].map(([m, calls]) => [m, meters(calls)]),
    ),
    participants: Object.fromEntries(
      [...byParticipant].map(([participant, all]) => {
        const n = all.length,
          filter = (fn: (r: Result) => unknown) => all.filter(fn);
        const successful = filter((r) => r.success).length;
        const reviewed = filter(
          (r) => r.evidence.approved === true && r.vote.residual !== null,
        );
        const up = filter((r) => r.strategy);
        const recovered = (mode?: string) => {
          const group = up.filter((r) => !mode || r.strategy?.mode === mode);
          return {
            ...rate(group.filter((r) => r.success).length, group.length),
            ...meters(group.flatMap((r) => r.calls.slice(r.strategy!.at))),
          };
        };
        const total = amount(all.map(cost));
        const ms = sum(all.map((r) => r.ms));
        const d = (r: Result) => r.evidence.detail;
        const count = (k: string) => filter((r) => d(r)[k] === true).length;
        const units = (k: string) => sum(all.map((r) => Number(d(r)[k] ?? 0)));
        const escalation =
          participant === "adaptive" ? filter((r) => !d(r).control).length : 0;
        const review = count("review") === n;
        const required = units("required"),
          normal = count("clean");
        const complete =
          review &&
          new Set(all.map((r) => r.task)).size === d(all[0]).questionCount;
        const components = review
          ? reviewComponents(
              n,
              required,
              required - units("missed"),
              normal,
              count("cleanApproval"),
              count("correct"),
              units("evidence"),
              units("fix"),
              filter((r) => r.evidence.executed).length,
            )
          : null;
        const subtotal =
          components && complete && required
            ? Number(
                sum(Object.values(components).map((x) => x ?? 0)).toFixed(4),
              )
            : null;
        const corrections = filter((r) => r.evidence.repairs > 0);
        const sessions = (set: Result[]) => ({
          ...rate(set.filter((r) => r.success).length, set.length),
          ...meters(set.flatMap((r) => r.calls)),
        });
        return [
          participant,
          {
            n,
            first: rate(
              filter((r) => r.evidence.first).length,
              filter((r) => r.evidence.first !== null).length,
            ),
            executed: countEvidence(all, "executed"),
            approved: countEvidence(all, "approved"),
            success: rate(successful, n),
            averageScore: review
              ? normal
                ? subtotal
                : null
              : count("control")
                ? null
                : sum(all.map((r) => r.score)) / n,
            independentChecks: rate(
              filter((r) => r.vote.residual !== null).length,
              n,
            ),
            steps: Object.fromEntries(
              [
                ...Map.groupBy(
                  all.flatMap((r) => r.calls),
                  (t) => t.step ?? "response",
                ),
              ].map(([step, calls]) => [step, meters(calls)]),
            ),
            repairResults: {
              any: sessions(corrections),
              self: sessions(corrections.filter((r) => d(r).kind === "self")),
              cross: sessions(corrections.filter((r) => d(r).kind === "cross")),
              provided: sessions(
                corrections.filter((r) => d(r).kind === "provided"),
              ),
            },
            initialStrategySuccess: rate(
              filter((r) => !r.strategy && r.success && !d(r).control).length,
              filter((r) => !d(r).control).length,
            ),
            transitionReasons: Object.fromEntries(
              [...Map.groupBy(up, (r) => r.strategy!.reason)].map(([k, v]) => [
                k,
                v.length,
              ]),
            ),
            residual: rate(
              reviewed.filter((r) => r.vote.residual! > 0).length,
              reviewed.length,
            ),
            normalHold: rate(count("expectedHold"), n),
            repairs: sum(all.map((r) => r.evidence.repairs)),
            reasons: Object.fromEntries(
              [...Map.groupBy(all, (r) => r.evidence.reason)].map(([k, v]) => [
                k,
                v.length,
              ]),
            ),
            nanoUSD: total,
            perSuccess:
              successful && total.total !== null
                ? total.total / successful
                : null,
            ms,
            msPerSuccess: successful ? ms / successful : null,
            escalation: rate(up.length, escalation),
            recovered: recovered(),
            handoff: recovered("handoff"),
            rebuild: recovered("rebuild"),
            review: {
              components,
              subtotal,
              maximum: subtotal === null ? null : normal ? 100 : 75,
              falseBlock: rate(count("falseBlock"), normal),
              missed: rate(units("missed"), units("required")),
            },
            discovery: {
              valid: rate(units("valid"), units("groups")),
              useful: rate(units("used"), units("groups")),
              duplicate: rate(units("duplicates"), units("proposals")),
              perValid:
                total.total !== null && units("valid")
                  ? total.total / units("valid")
                  : null,
            },
          },
        ];
      }),
    ),
  };
}
function countEvidence(rows: Result[], key: "executed" | "approved") {
  return rate(
    rows.filter((r) => r.evidence[key]).length,
    rows.filter((r) => r.evidence[key] !== null).length,
  );
}
