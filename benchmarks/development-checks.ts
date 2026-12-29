import { Halt, type Policy, type Stage } from "../src/policy.ts";
import {
  docker,
  edit,
  validate,
  type Edit,
  type Runner,
} from "../src/workspace.ts";

type HeldOut = {
  acceptance: Stage;
  regression: Stage;
};

export function checkCandidate(
  baseDirectory: string,
  edits: Edit[],
  policy: Policy,
  heldOut: HeldOut,
  runner: Runner = docker,
) {
  let acceptance: boolean | null = null;
  let regression: boolean | null = null;
  try {
    const changes = edit(baseDirectory, edits, policy);
    validate(
      baseDirectory,
      changes,
      policy,
      runner,
      baseDirectory,
      undefined,
      [],
      (candidate) => {
        acceptance = runner(candidate, policy.image, heldOut.acceptance, []).ok;
        regression = runner(candidate, policy.image, heldOut.regression, []).ok;
      },
    );
    return {
      acceptance,
      regression,
      passed: acceptance === true && regression === true,
      reason: !acceptance
        ? "acceptance"
        : !regression
          ? "regression"
          : "success",
    };
  } catch (error) {
    if (!(error instanceof Halt)) throw error;
    return { acceptance, regression, passed: false, reason: error.code };
  }
}
