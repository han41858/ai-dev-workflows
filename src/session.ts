import { setTimeout as delay } from 'node:timers/promises';
import { matchesGrantBase } from './repair-context.ts';
import type { Step } from './model/profile.ts';
import type { CheckpointJournal } from './github/checkpoint.ts';
import { scope, branch } from './dependencies.ts';
import {
  Halt,
  hash,
  isSha,
  positive,
  proof,
  requireThat,
  type Policy,
  type State,
  type Status,
  type Intent,
  type Ci,
} from './policy.ts';
import {
  developmentLabel,
  approval,
  GitHub,
  has,
  matchesPull,
  boundedReads,
  unconditional,
  type Json,
} from './github/client.ts';
export { scope, branch };
export interface Runtime {
  config: Policy;
  repo: GitHub;
  pub: GitHub;
  key: string;
  issue: number;
  runId: number;
  attempt: number;
  resume: boolean;
  note?: string;
  reviewHead?: string;
  developmentAttempt?: string;
  ciAttempt?: string;

  checkpoint?: string;
  followUp?: boolean;
  triggerLabel?: string;
  policySHA: string;
}
// Model steps, and the interval between a complete check and the first change that follows it.
export type Phase = Step | 'entry';
export abstract class Session {
  reviewChanged = false;
  observedCi?: { proof: string; result: Ci };
  rt: Runtime;
  journal: Pick<CheckpointJournal, 'save' | 'last' | 'find'>;
  s: State;
  started = Date.now();
  constructor(rt: Runtime, journal: Pick<CheckpointJournal, 'save' | 'last' | 'find'>, s: State) {
    this.rt = rt;
    this.journal = journal;
    this.s = s;
  }
  get config() {
    return this.rt.config;
  }
  get pub() {
    return this.rt.pub;
  }
  get repo() {
    return this.rt.repo;
  }
  get branch() {
    return branch(this.s.issue);
  }
  get marker() {
    return '<!-- ai-dev-workflows ' + this.s.repo + ' issue ' + this.s.issue + ' -->';
  }
  async save(status?: Status, phase?: string, reasonCode?: string, reason?: string) {
    if (status) {
      this.s.status = status;
      delete this.s.failureKind;
      this.s.reasonCode = reasonCode;
      delete this.s.reasonDetailCode;
      if (reason) this.s.reason = reason;
      else delete this.s.reason;
    }
    if (phase) {
      this.s.phase = phase;
      delete this.s.model;
    }
    await this.journal.save(this.s, this.config.limits);
  }
  // A step shown only for progress. An engine that can store it with the next durable
  // record overrides this, and must still save every fact that affects a resumption.
  async mark(status: Status, phase: string) {
    await this.save(status, phase);
  }
  protected guardReader() {
    return this.repo;
  }
  async guard(verifyHead = true, step?: Phase) {
    const { s } = this;
    const repo = this.guardReader();
    requireThat(
      Date.now() - this.started < this.config.limits.minutes * 60000,
      'time_limit',
      '전체 실행 시간을 초과했습니다.',
    );
    requireThat(
      s.repo === this.config.repository && s.policy === this.rt.policySHA,
      'policy_changed',
      '이전 실행과 적용 정책이 다릅니다.',
    );
    const issue = await repo.call('/issues/' + s.issue);
    requireThat(
      issue?.number === s.issue &&
        typeof issue.state === 'string' &&
        typeof issue.title === 'string',
      'api_contract',
      '이슈 응답을 확인할 수 없습니다.',
    );
    requireThat(
      !issue.pull_request &&
        issue.state === 'open' &&
        !has(issue, 'ai:stop') &&
        developmentLabel(issue),
      'stopped',
      '실행 승인이 취소됐거나 이슈가 닫혔습니다.',
    );
    if (verifyHead)
      requireThat(
        (await repo.head(this.branch)) === (s.head ?? null),
        'head_changed',
        '작업 브랜치가 수동으로 변경됐습니다.',
      );
    const grant = s.ciGrant;
    if (grant && !s.mergedSha) {
      requireThat(
        grant.stop === s.confirmedStop &&
          grant.pr === s.pullNumber &&
          matchesGrantBase(grant, s.base, s.head, s.counts) &&
          (await repo.writer(grant.actor)) &&
          (s.head !== grant.head || (await repo.head(this.config.base)) === s.base),
        'scope_changed',
        'CI 추가 승인이 철회되었거나 기준이 변경됐습니다.',
      );
      if (s.head === grant.head) await this.failedCI();
    }
    await this.verifyPreflight(repo, issue, step);
    return issue;
  }
  protected async verifyPreflight(repo: GitHub, issue: Json, _step?: Phase) {
    const { s } = this;
    const label = developmentLabel(issue);
    const grant = label && (await approval(repo, issue, label));
    requireThat(
      s.scope === scope(issue) && grant && grant.id === s.approval && s.developer === 'codex',
      'scope_changed',
      '요청 또는 승인 범위가 변경됐습니다.',
    );
    requireThat(
      !grant.stopId || s.confirmedStop === grant.stopId,
      'stopped',
      '중단 기록이 있습니다. 담당자가 수동으로 재개하세요.',
    );
    if (!s.base) {
      const edited = await repo.lastEdit(issue.node_id);
      requireThat(
        !edited || Date.parse(edited) < Date.parse(grant.created_at),
        'scope_changed',
        '승인 후 이슈가 바뀌었습니다. 변경된 요청을 다시 승인하세요.',
      );
    }
    await this.verifyPolicy(repo);
    if (s.plan)
      requireThat(
        (await this.plan(issue, repo)).ready,
        'dependency_changed',
        '선행 작업의 완료 근거가 변경됐습니다.',
      );
  }
  protected async verifyPolicy(repo: GitHub) {
    const latest = await repo.call(
      '/contents/.github/ai-development.json?ref=' + encodeURIComponent(this.config.base),
    );
    requireThat(
      latest.type === 'file' &&
        hash(Buffer.from(latest.content, 'base64').toString()) === this.rt.policySHA,
      'policy_changed',
      '저장소 설정이 바뀌었습니다.',
    );
  }
  private pullMismatch(
    code: string,
    reason: 'api_contract' | 'pr_changed' | 'pr_closed' = 'pr_changed',
  ): never {
    console.error(JSON.stringify({ event: 'pr_mismatch', code }));
    throw new Halt(
      reason,
      reason === 'api_contract'
        ? 'PR 응답을 확인할 수 없습니다.'
        : reason === 'pr_closed'
          ? 'PR이 닫혔습니다.'
          : '연결 PR의 대상 또는 HEAD가 다릅니다.',
    );
  }
  private async readPull(number: number | undefined): Promise<Json> {
    const pr = await this.repo.call('/pulls/' + number).catch((error) => {
      if (error instanceof Halt && error.code === 'api_contract')
        this.pullMismatch('response', 'api_contract');
      throw error;
    });
    if (
      !positive(number) ||
      !positive(pr?.number) ||
      !isSha(pr.head?.sha) ||
      typeof pr.draft !== 'boolean' ||
      !['open', 'closed'].includes(pr.state) ||
      (pr.body != null && typeof pr.body !== 'string')
    )
      this.pullMismatch('response', 'api_contract');
    if (pr.number !== number) this.pullMismatch('number', 'api_contract');
    if (pr.head.repo?.full_name !== this.s.repo) this.pullMismatch('head_repository');
    if (pr.head.ref !== this.branch) this.pullMismatch('head_branch');
    if (pr.base?.repo?.full_name !== this.s.repo) this.pullMismatch('base_repository');
    if (pr.base.ref !== this.config.base) this.pullMismatch('base_branch');
    if (!pr.body?.includes(this.marker)) this.pullMismatch('marker');
    return pr;
  }
  async pull(open = false) {
    const pr = await this.readPull(this.s.pullNumber);
    if (pr.head.sha !== this.s.head) this.pullMismatch('head');
    if (open && pr.state !== 'open') this.pullMismatch('state', 'pr_closed');
    return pr;
  }
  // Called only after the push reservation has been settled against the remote ref.
  async pullAfterPush(number: number, push: Extract<Intent, { kind: 'push' }>) {
    let retries = 0;
    const log = (result: string, code: string) =>
      console.error(JSON.stringify({ event: 'pr_publication', result, code, retries }));
    const read = async () => {
      if (this.s.pullNumber !== number) this.pullMismatch('number');
      const pr = await this.readPull(number);
      if (pr.state !== 'open')
        this.pullMismatch('state', pr.head.sha === push.sha ? 'pr_closed' : 'pr_changed');
      if (pr.head.sha === push.sha) return true;
      if (pr.head.sha !== push.previous) this.pullMismatch('head');
      return false;
    };
    const timeout = new Halt('pr_changed', '제한 시간 내 PR HEAD를 확인하지 못했습니다.');
    let hold = 'verification_failed';
    try {
      if (await unconditional(read)) return;
      const controller = new AbortController();
      const { signal } = controller;
      try {
        await Promise.race([
          delay(5000, undefined, { signal }).then(() => {
            controller.abort(timeout);
            throw timeout;
          }),
          boundedReads(signal, async () => {
            for (const pause of [250, 750]) {
              retries++;
              log('retry', 'previous_head');
              await delay(pause, undefined, { signal });
              await this.guard();
              signal.throwIfAborted();
              requireThat(
                (await this.repo.head(this.config.base)) === push.base,
                'base_moved',
                '기준이 다시 변경됐습니다.',
              );
              signal.throwIfAborted();
              const fresh = await read();
              signal.throwIfAborted();
              if (fresh) return;
            }
            hold = 'stale_exhausted';
            this.pullMismatch('head');
          }),
        ]);
      } finally {
        controller.abort();
      }
      log('recovered', 'expected_head');
    } catch (error) {
      log('held', error === timeout ? 'deadline' : hold);
      throw error;
    }
  }
  abstract plan(issue: Json, repo?: GitHub): Promise<{ ready: boolean; plan: string }>;
  async failedCI() {
    const { s, config, repo } = this;
    requireThat(
      s.head &&
        s.pullNumber &&
        s.base &&
        s.base === (await repo.head(config.base)) &&
        s.validated === proof(s.base, s.head) &&
        s.reviewed === s.validated &&
        (await this.pull()).state === 'open',
      'ci_candidate',
      '검증·리뷰와 최신 기준을 확인하세요.',
    );
    const run = await repo.ciRun(config, s.head, s.pullNumber);
    requireThat(
      run?.status === 'completed' &&
        run.conclusion === 'failure' &&
        positive(run.id) &&
        positive(run.run_attempt) &&
        this.rt.ciAttempt === run.id + '/' + run.run_attempt,
      'ci_attempt',
      '현재 HEAD의 최신 실패 실행과 시도를 확인하세요.',
    );
    return { workflow: config.ci.workflow, runId: run.id, attempt: run.run_attempt, head: s.head };
  }
  abstract write(
    intent: Intent,
    send: () => Promise<void>,
    before?: () => Promise<unknown>,
    // Stored in the same record that confirms the write. Never applied to an unconfirmed one.
    settled?: Partial<State>,
  ): Promise<void>;
  beforeModel?: (kind: 'develop' | 'review', count: number) => Promise<void>;
  afterModel?: (known: boolean) => Promise<void>;
  async findPull() {
    const { s } = this;
    const results = await this.repo.list(
      '/pulls?state=all&head=' + encodeURIComponent(s.repo.split('/')[0] + ':' + this.branch),
    );
    if (!results.length) return;
    requireThat(
      results.length === 1 &&
        s.head &&
        matchesPull(results[0], s.repo, this.branch, this.config.base, s.head) &&
        results[0].body?.includes(this.marker),
      'pr_changed',
      '기존 PR 연결을 확인하세요.',
    );
    return results[0];
  }
}
