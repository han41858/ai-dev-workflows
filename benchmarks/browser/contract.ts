export const image53 =
  'node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530';
export type Files = Record<string, string>;
export type Check = {
  code: string;
  tests: number;
  pass: number;
  positions?: number[];
  results?: boolean[];
};
export type Run = {
  formatted: Files;
  public: Check;
  acceptance?: Check;
  regression?: Check;
  authored?: Record<'base' | 'final' | 'mutant', Check>;
};
export type Fixture = {
  base: Files;
  solution: Files;
  mutant: Files;
  public: string;
  acceptance: string;
  regression: string;
};
