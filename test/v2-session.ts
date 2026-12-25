// The historical runner is used only by regression tests of shared components.
import { Session as BaseSession, type Runtime as BaseRuntime } from '../src/session.ts';
export { scope, branch } from '../src/session.ts';
export type Runtime = BaseRuntime & { sequence?: string };
import { Journal } from './v2-journal.ts';
import { display } from '../src/github/journal.ts';
import { appendFileSync } from 'node:fs';
import {
  assessCompletion,
  blockers,
  mergedOnBase,
  type ChildEvidence,
} from '../src/dependencies.ts';
import {
  charge,
  hash,
  positive,
  proof,
  requireThat,
  type State,
  type Policy,
  type Intent,
} from '../src/policy.ts';
import { approval, has, developmentLabel, GitHub, type Json } from '../src/github/client.ts';
export class Session extends BaseSession {
  declare rt: Runtime;
  manualStarted = false;
  async checkCi(head: string, pr: number) {
    const candidate = proof(this.s.base!, head);
    this.observedCi = { proof: candidate, result: 'unknown' };
    const result = await this.repo.ci(this.config, head, pr);
    this.observedCi.result = result;
    return result;
  }
  summary() {
    const path = process.env.GITHUB_STEP_SUMMARY;
    if (path) appendFileSync(path, display(this.s, this.config.limits) + '\n\n');
  }
  async plan(issue: Json, repo = this.repo) {
    return planFor(repo, this.config, this.rt.key, this.s, issue);
  }
  async write(intent: Intent, send: () => Promise<void>, before?: () => Promise<unknown>) {
    await this.reserve(intent);
    await before?.();
    try {
      await send();
    } catch {
      /* Reconcile the remote effect even after transport failure. */
    }
    await this.reconcile();
  }
  async reserve(intent: Intent) {
    requireThat(!this.s.pending, 'uncertain', '이전 쓰기 결과를 먼저 대조하세요.');
    charge(this.s, 'write_' + intent.kind, this.config.limits.attempts);
    this.s.pending = intent;
    await this.save();
  }
  async reconcile(allowRetry = false) {
    const { s } = this;
    const p = s.pending;
    if (!p) return;
    if (p.kind === 'push') {
      const actual = await this.repo.head(this.branch);
      if (actual === p.sha) {
        s.head = p.sha;
        s.base = p.base;
        s.validated = proof(p.base, p.sha);
        delete s.reviewed;
      } else
        requireThat(
          allowRetry && actual === p.previous,
          'uncertain_push',
          '커밋 게시 여부를 확인하세요.',
        );
    } else if (p.kind === 'pr') {
      const pr = await this.findPull();
      if (pr) s.pullNumber = pr.number;
      else requireThat(allowRetry, 'uncertain_pr', 'PR 게시 여부를 확인하세요.');
    } else {
      const pr = await this.pull();
      if (p.kind === 'ready')
        requireThat(!pr.draft || allowRetry, 'uncertain_ready', 'PR 준비 상태를 확인하세요.');
      else if (p.kind === 'merge')
        requireThat(pr.merged || allowRetry, 'uncertain_merge', '머지 결과를 확인하세요.');
      else requireThat(pr.merged, 'uncertain_close', '머지 결과를 확인하세요.');
    }
    delete s.pending;
    await this.save();
  }
}

export async function planFor(
  repo: GitHub,
  config: Policy,
  key: string,
  s: State,
  issue: Json,
  confirmation?: string,
) {
  const body = config.dependencies?.body === true;
  const { issues: deps, pulls } = await blockers(repo, issue, body);
  const children = await repo.list('/issues/' + s.issue + '/sub_issues');
  requireThat(
    !children.length && !has(issue, 'ai:sequential'),
    'parent',
    '상위 조율 이슈는 직접 개발할 수 없습니다.',
  );
  const parent = await repo.call('/issues/' + s.issue + '/parent', 'GET', undefined, true);
  const previous = new Set<number>();
  let order: number[] = [];
  if (!parent || !has(parent, 'ai:sequential')) {
    requireThat(
      !s.parentOrder && !confirmation,
      'sequence_changed',
      '기존 순차 계획을 확인하세요.',
    );
    if (parent) {
      requireThat(
        parent.repository_url === issue.repository_url &&
          parent.state === 'open' &&
          !has(parent, 'ai:stop') &&
          !developmentLabel(parent),
        'parent_policy',
        '상위 이슈 상태를 확인하세요.',
      );
      const events = await repo.list('/issues/' + parent.number + '/events');
      requireThat(
        s.plan || !events.some((e) => e.label?.name === 'ai:sequential' && e.event === 'unlabeled'),
        'sequence_changed',
        '순차 라벨 제거로 기존 계획을 해제할 수 없습니다.',
      );
    }
  } else {
    // Keep the signed independent plan intact if a parent is switched mid-run.
    requireThat(
      !s.plan || s.parentOrder || confirmation,
      'sequence_changed',
      '기존 독립 작업의 계획을 확인하세요.',
    );
    const parentGrant = await approval(repo, parent, 'ai:sequential');
    requireThat(
      config.sequential &&
        parent.repository_url === issue.repository_url &&
        has(parent, 'ai:sequential') &&
        !developmentLabel(parent) &&
        parent.state === 'open' &&
        !has(parent, 'ai:stop') &&
        parentGrant &&
        !parentGrant.stopId,
      'parent_policy',
      '상위 이슈의 순차 승인을 확인하세요.',
    );
    const siblings = await repo.list('/issues/' + parent.number + '/sub_issues');
    requireThat(
      siblings.every(
        (v) =>
          v.repository_url === issue.repository_url &&
          !v.sub_issues_summary?.total &&
          !has(v, 'ai:sequential') &&
          !v.pull_request,
      ),
      'nested',
      '다른 저장소 또는 중첩된 하위 이슈입니다.',
    );
    order = siblings.map((v) => v.number);
    const signature = hash(JSON.stringify([parent.number, order]));
    if (confirmation) {
      requireThat(
        confirmation === parent.number + '/' + order.join(',') &&
          !s.base &&
          !s.head &&
          !s.pullNumber &&
          !s.pending &&
          ['waiting_dependency', 'needs_human'].includes(s.status),
        'sequence_changed',
        '아직 시작하지 않은 다음 작업과 전체 순서를 확인하세요.',
      );
      s.confirmedOrder = signature;
      delete s.parentOrder;
      delete s.plan;
    }
    requireThat(
      !s.parentOrder || s.parentOrder === signature,
      'sequence_changed',
      '상위 이슈 구성이 바뀌었습니다.',
    );
    if (!s.parentOrder) {
      for (const sibling of order) {
        if (sibling === s.issue) continue;
        const record = await new Journal(repo, sibling, key).load();
        requireThat(
          confirmation
            ? order.indexOf(sibling) < order.indexOf(s.issue)
              ? record?.status === 'completed'
              : !record ||
                (!record.base &&
                  !record.head &&
                  !record.pullNumber &&
                  !record.pending &&
                  ['waiting_dependency', 'needs_human'].includes(record.status))
            : !record || record.parentOrder === signature,
          'sequence_changed',
          '기존 하위 작업과 순서가 다릅니다.',
        );
      }
    }
    s.parentOrder = signature;
    const index = order.indexOf(s.issue);
    requireThat(index >= 0, 'sequence_changed', '순차 관계가 변경됐습니다.');
    order.slice(0, index).forEach((n) => previous.add(n));
  }
  for (const d of deps) {
    requireThat(!d.pull_request && positive(d.number), 'dependency', '선행 이슈를 확인하세요.');
    requireThat(
      d.repository_url === issue.repository_url &&
        d.number !== s.issue &&
        (!order.includes(d.number) || previous.has(d.number)),
      'dependency_order',
      '선행 관계가 순서와 일치하지 않습니다.',
    );
    previous.add(d.number);
  }
  if (deps.length || (body && previous.size)) {
    const done = new Set<number>();
    const visit = async (n: number, stack: Set<number>): Promise<void> => {
      requireThat(!stack.has(n), 'dependency_cycle', '순환하는 선행 관계입니다.');
      if (done.has(n)) return;
      const node = body ? await repo.call('/issues/' + n) : { number: n };
      if (body)
        requireThat(
          node.number === n && !node.pull_request && node.repository_url === issue.repository_url,
          'dependency',
          '같은 저장소의 선행 이슈를 확인하세요.',
        );
      const nested = await blockers(repo, node, body);
      const path = new Set([...stack, n]);
      for (const prev of nested.issues) {
        requireThat(
          prev.repository_url === issue.repository_url &&
            positive(prev.number) &&
            !prev.pull_request,
          'dependency',
          '같은 저장소의 선행 이슈만 처리합니다.',
        );
        requireThat(
          !order.includes(prev.number) || order.indexOf(prev.number) < order.indexOf(s.issue),
          'dependency_order',
          '선행 순서를 확인하세요.',
        );
        await visit(prev.number, path);
      }
      done.add(n);
    };
    for (const n of body ? previous : deps.map((d) => d.number)) await visit(n, new Set([s.issue]));
  }
  const plan = hash(
    JSON.stringify([parent?.number, order, [...previous], ...(pulls.length ? [pulls] : [])]),
  );
  requireThat(!s.plan || s.plan === plan, 'sequence_changed', '순서나 선행 관계가 바뀌었습니다.');
  for (const n of pulls)
    if (!(await mergedOnBase(repo, config, n)))
      return {
        plan,
        ready: false,
        reason: '선행 PR #' + n + '의 기준 브랜치 머지를 확인할 수 없습니다.',
      };
  for (const n of previous) {
    const sequential = order.includes(n);
    const expected = sequential && !s.confirmedOrder ? s.parentOrder : undefined;
    const evidence = await childEvidence(
      repo,
      config,
      key,
      s.policy,
      n,
      expected,
      config.dependencies?.githubCompletion === true && !(s.confirmedOrder && sequential),
    );
    if (!evidence.source) return { plan, ready: false, reason: evidence.reason };
  }
  return { plan, ready: true };
}

export async function verifiedChild(...args: Parameters<typeof childEvidence>) {
  return !!(await childEvidence(...args)).source;
}

export async function childEvidence(
  repo: GitHub,
  config: Policy,
  key: string,
  policy: string,
  n: number,
  order?: string,
  githubCompletion = false,
): Promise<ChildEvidence<State>> {
  const predecessor = await new Journal(repo, n, key).load();
  return assessCompletion(repo, config, policy, n, order, githubCompletion, predecessor);
}
