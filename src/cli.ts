import { RateLimitError } from './github/rate-limit.ts';
import { EngineTrace } from './github/engine-trace.ts';
import { HttpCounts } from './github/http-counts.ts';
import { handoff, observeOutcomes } from './outcome.ts';
import { GithubUnavailable } from './diagnostic.ts';
import { appendFileSync, readFileSync } from 'node:fs';
import { parsePolicy, requireThat, hash, Halt, positive } from './policy.ts';
import { GitHub } from './github/client.ts';
import { runV3 } from './pipeline.ts';
import { headHandoff } from './v3/head-handoff.ts';
import { validationTimings } from './validation-timing.ts';
import { decisionReason, reconcileSignal, reconcileV3 } from './reconcile.ts';

const env = process.env;
const req = (name: string) => {
  const v = env[name]?.trim();
  requireThat(v, 'missing_variable', name + ' 설정을 확인하세요.');
  return v;
};
const summary = (body: string) => {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, body + '\n');
};
const counts = new HttpCounts();
const validation = validationTimings();
const trace = new EngineTrace(
  Number(env.GITHUB_RUN_ID),
  Number(env.GITHUB_RUN_ATTEMPT),
  env.AI_ENGINE_REPOSITORY,
  env.AI_ENGINE_REF,
);
async function main() {
  const stage = req('AI_STAGE');
  counts.stage = stage;
  const repo = new GitHub(req('GITHUB_REPOSITORY'), req('GH_TOKEN'), fetch, counts);
  const start = Date.now();
  repo.deadline = start + (stage === 'v3-reconcile' ? 14 : 88) * 60000;
  const key = req('AI_STATE_KEY');
  const event = JSON.parse(readFileSync(req('GITHUB_EVENT_PATH'), 'utf8'));
  const source = event.repository?.default_branch;
  requireThat(
    event.repository?.full_name === repo.repo &&
      source &&
      env.GITHUB_REF === 'refs/heads/' + source &&
      env.GITHUB_REF_PROTECTED === 'true',
    'untrusted_ref',
    '보호된 기본 브랜치에서만 실행할 수 있습니다.',
  );
  const data = await repo.call('/contents/.github/ai-development.json?ref=' + req('GITHUB_SHA'));
  requireThat(
    data.type === 'file' && data.encoding === 'base64',
    'configuration',
    '설정 파일이 필요합니다.',
  );
  const raw = Buffer.from(data.content, 'base64').toString();
  const config = parsePolicy(raw);
  trace.limits = config.limits;
  repo.deadline = Math.min(repo.deadline, start + config.limits.minutes * 60000);
  requireThat(
    config.base === source && config.repository === repo.repo,
    'target',
    '대상 저장소가 다릅니다.',
  );
  await repo.access(config.base);
  const rerun = Number(env.GITHUB_RUN_ATTEMPT) > 1;
  if (stage === 'v3-reconcile') {
    if (!reconcileSignal(req('GITHUB_EVENT_NAME'), event, config)) return;
    const ids = await reconcileV3(repo, config, key, hash(raw), summary, Date.now(), {
      rerun,
      automatic: env.GITHUB_EVENT_NAME !== 'workflow_dispatch',
    });
    summary('후속 대조 완료 · 실행 요청 ' + ids.length + '건');
    return;
  }
  const released =
    env.GITHUB_EVENT_NAME === 'issues' &&
    event.action === 'unlabeled' &&
    ['preview', 'ai:manual-merge'].includes(event.label?.name);
  const labeled =
    env.GITHUB_EVENT_NAME === 'issues' &&
    event.action === 'labeled' &&
    event.label?.name === 'ai:develop';
  requireThat(
    released || labeled || env.GITHUB_EVENT_NAME === 'workflow_dispatch',
    'event',
    '개발 이벤트를 확인하세요.',
  );
  const issue = Number(released || labeled ? event.issue?.number : event.inputs?.issue);
  requireThat(positive(issue), 'issue', '이슈 번호가 필요합니다.');
  requireThat(
    ['v3-issue', 'v3-merge', 'v3-followup'].includes(stage),
    'mode',
    'v3 호출부 세 파일을 함께 갱신하세요.',
  );
  const resume = !released && !labeled && String(event.inputs.resume) === 'true';
  if (resume)
    requireThat(
      (await repo.writer(req('GITHUB_ACTOR'))) &&
        (await repo.writer(req('GITHUB_TRIGGERING_ACTOR'))),
      'operator',
      '쓰기 권한이 있는 담당자가 재개해야 합니다.',
    );
  const manual = stage === 'v3-issue' && !released && !labeled ? event.inputs : {};
  const incoming = handoff(event.inputs?.checkpoint);
  const checkpoint = manual.checkpoint === undefined ? undefined : incoming.checkpoint;
  requireThat(
    checkpoint === undefined || (!resume && /^[a-f0-9]{64}$/.test(checkpoint)),
    'checkpoint',
    '대조 인계 값을 확인하세요.',
  );
  const note = manual.development_note?.trim() || undefined;
  const reviewHead = manual.review_head?.trim() || undefined;
  const developmentAttempt = manual.manual_development_attempt?.trim() || undefined;
  const ciAttempt = manual.manual_ci_attempt?.trim() || undefined;
  requireThat(
    !Object.hasOwn(manual, 'confirm_sequence'),
    'manual_input',
    '승인 당시 순서를 복원하세요.',
  );
  requireThat(
    (!note && !developmentAttempt && !reviewHead && !ciAttempt) ||
      (resume &&
        (note?.length ?? 0) <= 2000 &&
        [developmentAttempt, reviewHead, ciAttempt].filter(Boolean).length <= 1 &&
        req('GITHUB_RUN_ATTEMPT') === '1'),
    'manual_input',
    '수동 재개와 하나의 승인 대상을 선택하세요.',
  );
  requireThat(
    !note?.startsWith('approve-ci:') || ciAttempt,
    'manual_input',
    '추가 조건은 수동 CI 보완에서만 승인할 수 있습니다.',
  );
  requireThat(
    headHandoff(note, reviewHead) !== false,
    'manual_input',
    '기존 PR 번호, 전체 HEAD SHA와 보완 참여 모델을 확인하세요.',
  );
  const pub = new GitHub(repo.repo, req('AI_GITHUB_TOKEN'), fetch, counts);
  const rt = {
    trace,
    config,
    repo,
    pub,
    key,
    issue,
    resume,
    checkpoint,
    note,
    reviewHead,
    developmentAttempt,
    ciAttempt,
    followUp: released,
    triggerLabel: labeled ? event.label.name : undefined,
    runId: Number(req('GITHUB_RUN_ID')),
    attempt: Number(req('GITHUB_RUN_ATTEMPT')),
    policySHA: hash(raw),
  };
  observeOutcomes(
    repo,
    issue,
    rt.runId,
    rt.attempt,
    resume ||
      rerun ||
      released ||
      (!labeled &&
        (incoming.manual ||
          env.GITHUB_ACTOR !== 'github-actions[bot]' ||
          env.GITHUB_TRIGGERING_ACTOR !== 'github-actions[bot]')),
  );
  const abandon = manual.abandon_reservation?.trim() || undefined;
  requireThat(
    !abandon ||
      (resume &&
        /^[a-f0-9]{64}$/.test(abandon) &&
        !note &&
        !ciAttempt &&
        !reviewHead &&
        !developmentAttempt),
    'manual_input',
    'v3 입력을 확인하세요.',
  );
  pub.role = 'publisher';
  pub.deadline = repo.deadline;
  const first = stage === 'v3-issue';
  const d = await runV3(
    {
      ...rt,
      triggerLabel: first ? rt.triggerLabel : undefined,
      resume: first && resume,
      actor: first && resume ? req('GITHUB_ACTOR') : undefined,
      abandon,
    },
    first ? 'issue' : stage === 'v3-merge' ? 'merge' : 'followup',
    { measureValidation: validation.measure },
  );
  if (env.GITHUB_OUTPUT)
    appendFileSync(env.GITHUB_OUTPUT, 'ready=' + (d.action === 'queue_merge') + '\n');
  summary('이슈 #' + issue + ' · ' + d.action + ' · ' + decisionReason(d));
  if (d.reason === 'operation_uncertain' && /^[a-f0-9]{64}$/.test(d.target.reservation ?? ''))
    summary('미확정 예약 ID `' + d.target.reservation + '` · 외부 처리 결과를 먼저 확인하세요.');
  if (d.action === 'human') process.exitCode = 1;
}

main()
  .catch((error) => {
    const code =
      error instanceof Halt || error instanceof GithubUnavailable ? error.code : 'execution_error';
    console.error('자동화 실행 중단 · ' + code);
    const next =
      error instanceof RateLimitError
        ? new Date(error.retryAt).toISOString() + ' 이후 다시 대조하세요.'
        : code === 'checkpoint_legacy'
          ? '이전 실행 기록은 수동 확인이 필요합니다. 재실행을 멈추고 기존 PR과 미확정 쓰기를 확인하세요. 공통 엔진 docs/troubleshooting.md의 복구 절차를 따르세요.'
          : '설정, 권한과 마지막 상태 기록을 확인하세요.';
    summary('실행 중단 · ' + code + ' · ' + next);
    process.exitCode = 1;
  })
  .finally(() => {
    console.log(JSON.stringify(counts.summary()));
    summary(trace.summary());
    const repetitions = validation.repetitions();
    if (repetitions.length) {
      console.log(JSON.stringify({ event: 'validation_repetition', scopes: repetitions }));
      summary(
        [
          '### 격리 검사 반복 관측',
          '',
          '| 구분 | 확인 입력 | 미확인 | 반복 | 반복 시간(ms) | 결과 혼재 | 전부 성공한 반복 묶음 |',
          '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
          ...repetitions.map(
            ({ scope, observed, unknown, repeated, repeatedMs, mixed, successful }) =>
              `| ${scope} | ${observed} | ${unknown} | ${repeated} | ${repeatedMs} | ${mixed} | ${successful} |`,
          ),
        ].join('\n'),
      );
    }
    const timings = validation.measurements();
    if (timings.length) {
      console.log(JSON.stringify({ event: 'validation_timing', stages: timings }));
      summary(
        [
          '### 격리 검사 단계별 소요 시간',
          '',
          '| 구분 | 검사 | 실행 | 실패 | 합계(ms) |',
          '| --- | --- | ---: | ---: | ---: |',
          ...timings.map(
            ({ scope, name, runs, failures, ms }) =>
              `| ${scope} | ${name} | ${runs} | ${failures} | ${ms} |`,
          ),
        ].join('\n'),
      );
    }
  });
