import { fixture } from "../test/v3-fixture.mjs";

export const profiles = ["fast", "balanced", "quality", "adaptive"];

export async function simulateCycle(testContext, profile) {
  if (!profiles.includes(profile)) throw new Error("unknown profile");
  const run = fixture(testContext);
  run.rt.config.modelProfile = profile;
  const models = [];
  const request = run.hooks.request;
  run.hooks.request = async (url, options) => {
    const body = JSON.parse(options.body);
    models.push({
      model: body.model,
      role: body.text?.format?.name ?? "unknown",
    });
    return request(url, options);
  };

  const start = performance.now();
  const outcome = await run.run();
  const state = await run.read();
  return {
    mode: "mock",
    profile,
    outcome: outcome.reason,
    requests: models.length,
    calls: models,
    ms: Math.round(performance.now() - start),
    first:
      state?.evidence.validated !== undefined && (state.usage.repairs ?? 0) === 0,
    reviewed: Boolean(state?.evidence.reviewed),
    validated: Boolean(state?.evidence.validated),
    escalation: state?.execution.escalation?.reason ?? null,
    repairs: state?.usage.repairs ?? 0,
    cost: null,
    merged: run.local.mergeCount > 0,
  };
}
