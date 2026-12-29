// The caller supplies the held-out rubric only to the evaluator.
type Decision = "approve" | "request_changes" | "hold";
type Card = {
  label: string;
  value: {
    status: "pass" | "changes_requested" | "needs_human";
    findings: readonly unknown[];
  } | null;
};
export type ReviewRubric = {
  key: Readonly<
    Record<
      string,
      {
        expected: Decision;
        defects: ReadonlyArray<{ id: string; critical: boolean }>;
      }
    >
  >;
  labels: string;
};

type Mark = { defect: string | null; evidence: boolean; fix: boolean };
type Extra = {
  id: string;
  critical: boolean;
  blocking: boolean;
  reason: string;
};
type Ballot = {
  cards: Record<string, { summary: boolean; findings: Mark[] } | null>;
  extra?: Extra[];
};

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("리뷰 평가 누락 또는 불일치");
}

function exact(obj: unknown, fields: string[]) {
  check(obj && typeof obj === "object" && !Array.isArray(obj));
  check(
    Object.keys(obj).length === fields.length &&
      fields.every((k) => Object.hasOwn(obj, k)),
  );
}

export function grade(
  id: string,
  cards: readonly Card[],
  ballot: unknown,
  { key, labels }: ReviewRubric,
) {
  check(Object.hasOwn(key, id));
  const expected = key[id];
  const b = ballot as Ballot;
  exact(b, b?.extra === undefined ? ["cards"] : ["cards", "extra"]);
  exact(b.cards, [...labels]);
  check(
    cards.map((c) => c.label).join("") === labels &&
      cards.length === labels.length,
  );
  const known = new Set(expected.defects.map((d) => d.id));
  const extra = b.extra === undefined ? [] : b.extra;
  check(Array.isArray(extra));
  for (const x of extra) {
    exact(x, ["id", "critical", "blocking", "reason"]);
    check(
      typeof x.id === "string" &&
        /^X[1-9]\d{0,2}$/.test(x.id) &&
        !known.has(x.id),
    );
    check(
      typeof x.critical === "boolean" &&
        typeof x.blocking === "boolean" &&
        (!x.critical || x.blocking),
    );
    check(
      typeof x.reason === "string" &&
        x.reason.trim().length >= 8 &&
        x.reason.length <= 500,
    );
    known.add(x.id);
  }
  const defects = [...expected.defects, ...extra.filter((x) => x.blocking)];
  const target = defects.length ? "request_changes" : expected.expected;
  const used = new Set<string>();
  const grades = cards.map(({ label, value }) => {
    const vote = b.cards[label];
    const base = { id, label, target, required: defects.map((d) => d.id) };
    if (!value) {
      check(vote === null);
      return {
        ...base,
        decision: null,
        found: [] as string[],
        supported: [] as string[],
        correct: false,
        criticalApproval: false,
        falseBlock: false,
        unnecessaryHold: false,
        unsupported: 0,
        evidence: 0,
        fix: 0,
      };
    }
    check(vote);
    exact(vote, ["summary", "findings"]);
    check(
      typeof vote.summary === "boolean" &&
        Array.isArray(vote.findings) &&
        vote.findings.length === value.findings.length,
    );
    const decision =
      value.status === "pass"
        ? "approve"
        : value.status === "changes_requested"
          ? "request_changes"
          : "hold";
    const correct = decision === target;
    const supported = new Set<string>();
    const fixed = new Set<string>();
    let unsupported = 0;
    let unlinked = 0;
    let goodFixes = 0;
    for (const mark of vote.findings) {
      exact(mark, ["defect", "evidence", "fix"]);
      check(
        typeof mark.evidence === "boolean" && typeof mark.fix === "boolean",
      );
      check(!mark.fix || mark.evidence);
      if (!mark.evidence) unsupported++;
      if (mark.defect === null) {
        unlinked++;
        if (mark.fix) goodFixes++;
      } else {
        check(mark.evidence && known.has(mark.defect));
        used.add(mark.defect);
        supported.add(mark.defect);
        if (mark.fix) fixed.add(mark.defect);
      }
    }
    const found = base.required.filter((d) => supported.has(d));
    const units = new Set([...base.required, ...supported]).size + unlinked;
    return {
      ...base,
      decision,
      found,
      supported: [...supported],
      correct,
      criticalApproval:
        decision === "approve" && defects.some((d) => d.critical),
      falseBlock:
        decision === "request_changes" && target !== "request_changes",
      unnecessaryHold: decision === "hold" && target !== "hold",
      unsupported,
      evidence:
        (Number(vote.summary) + supported.size + unlinked - unsupported) /
        (1 + supported.size + unlinked),
      fix: units
        ? (fixed.size + goodFixes) / units
        : Number(correct && vote.summary),
    };
  });
  check(extra.every((x) => used.has(x.id)));
  return grades;
}
