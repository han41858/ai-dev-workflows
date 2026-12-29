import {
  compile,
  journal,
  type Config,
  type Sample,
  type Score,
  type Slot,
  type Vote,
} from "./core.ts";

export type MockAdapter = {
  material: (config: Config) => string;
  simulate: (config: Config, slot: Slot) => Promise<Sample>;
  score: (config: Config) => Score;
  vote: (config: Config) => Vote;
};

export function mock(
  config: Config,
  adapter: MockAdapter,
  owner: string,
  key: Buffer,
) {
  const plan = compile(config, adapter.material(config));
  const record = journal(owner, plan, key);
  const score = adapter.score(plan.config);
  return {
    plan,
    run: () => record.run((slot) => adapter.simulate(plan.config, slot)),
    cards: record.anonymous,
    lock: (votes: Record<string, Vote>) => record.lock(votes, score),
    mockVotes: () =>
      Object.fromEntries(
        record.anonymous().map(({ label }) => [
          label,
          adapter.vote(plan.config),
        ]),
      ),
    reveal: () => record.reveal(record.committed()),
  };
}
