import { HttpCounts } from './github/http-counts.ts';
import { handoff, observeOutcomes } from './outcome.ts';
import { setTimeout as pause } from 'node:timers/promises';
import { GithubUnavailable } from './diagnostic.ts';
import { appendFileSync, readFileSync } from 'node:fs';
import { parsePolicy, requireThat, hash, Halt, positive } from './policy.ts';
import { GitHub } from './github/client.ts';
import { run, runV3 } from './pipeline.ts';
import { selectEngine } from './v3/route.ts';
import { reconcile, reconcileSignal, reconcileV3 } from './reconcile.ts';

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
async function main() {
  let stage = req('AI_STAGE');
  counts.stage = stage;
  const repo = new GitHub(req('GITHUB_REPOSITORY'), req('GH_TOKEN'), fetch, counts);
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
  requireThat(
    config.base === source && config.repository === repo.repo,
    'target',
    '대상 저장소가 다릅니다.',
  );
  await repo.access(config.base);
  const rerun = Number(env.GITHUB_RUN_ATTEMPT) > 1;
  if (stage === 'mixed-reconcile') {
    if (!reconcileSignal(req('GITHUB_EVENT_NAME'), event, config, true)) return;
    const ids = await reconcileV3(repo, config, key, hash(raw), summary, Date.now(), {
      rerun,
      automatic: env.GITHUB_EVENT_NAME !== 'workflow_dispatch',
      pause: env.GITHUB_EVENT_NAME === 'push' ? pause : undefined,
    });
    summary('후속 대조 완료 · 실행 요청 ' + ids.length + '건');
    return;
  }
  if (stage === 'reconcile') {
    if (!reconcileSignal(req('GITHUB_EVENT_NAME'), event, config)) return;
    const tasks = await reconcile(
      repo,
      config,
      key,
      Date.now(),
      hash(raw),
      summary,
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch',
      env.GITHUB_EVENT_NAME === 'push' ? pause : undefined,
      undefined,
      rerun,
    );
    summary('후속 처리 대조 완료 · 재확인 요청 ' + tasks.length + '건');
    return;
  }
  const released =
    env.GITHUB_EVENT_NAME === 'issues' &&
    event.action === 'unlabeled' &&
    ['preview', 'ai:manual-merge'].includes(event.label?.name);
  const labeled =
    env.GITHUB_EVENT_NAME === 'issues' &&
    event.action === 'labeled' &&
    ['ai:develop', 'ai:develop:claude'].includes(event.label?.name);
  requireThat(
    released || labeled || env.GITHUB_EVENT_NAME === 'workflow_dispatch',
    'event',
    '개발 이벤트를 확인하세요.',
  );
  const issue = Number(released || labeled ? event.issue?.number : event.inputs?.issue);
  requireThat(positive(issue), 'issue', '이슈 번호가 필요합니다.');
  if (stage === 'select') {
    const engine = await selectEngine(
      repo,
      issue,
      key,
      env.AI_V3_ENABLED,
      env.AI_V3_NEW_ISSUES,
      labeled && req('GITHUB_RUN_ATTEMPT') === '1',
    );
    if (!engine) {
      summary('이슈 #' + issue + ' · 승인된 기존 실행이 없습니다.');
      return;
    }
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, 'engine=' + engine + '\n');
    stage = engine === 'v3' ? 'v3-issue' : 'develop';
    counts.stage = stage;
  } else
    requireThat(
      ['develop', 'complete', 'v3-merge', 'v3-followup'].includes(stage),
      'mode',
      '지원하지 않는 실행 단계입니다.',
    );
  const v3 = stage.startsWith('v3-');
  const resume = !released && !labeled && String(event.inputs.resume) === 'true';
  if (resume)
    requireThat(
      (await repo.writer(req('GITHUB_ACTOR'))) &&
        (await repo.writer(req('GITHUB_TRIGGERING_ACTOR'))),
      'operator',
      '쓰기 권한이 있는 담당자가 재개해야 합니다.',
    );
  const manual =
    (stage === 'develop' || stage === 'v3-issue') && !released && !labeled ? event.inputs : {};
  requireThat(
    v3 || !manual.abandon_reservation?.trim(),
    'manual_input',
    'v2에는 예약 포기 입력을 사용할 수 없습니다.',
  );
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
  const sequence = manual.confirm_sequence?.trim() || undefined;
  requireThat(
    (!note && !developmentAttempt && !reviewHead && !ciAttempt && !sequence) ||
      (resume &&
        (note?.length ?? 0) <= 2000 &&
        [developmentAttempt, reviewHead, ciAttempt, sequence].filter(Boolean).length <= 1 &&
        req('GITHUB_RUN_ATTEMPT') === '1'),
    'manual_input',
    '수동 재개와 하나의 승인 대상을 선택하세요.',
  );
  const pub = new GitHub(repo.repo, req('AI_GITHUB_TOKEN'), fetch, counts);
  const rt = {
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
    sequence,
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
  if (v3) {
    const abandon = manual.abandon_reservation?.trim() || undefined;
    requireThat(
      !sequence &&
        (!abandon ||
          (resume &&
            /^[a-f0-9]{64}$/.test(abandon) &&
            !note &&
            !ciAttempt &&
            !reviewHead &&
            !developmentAttempt)),
      'manual_input',
      'v3 입력을 확인하세요.',
    );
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
    );
    if (env.GITHUB_OUTPUT)
      appendFileSync(env.GITHUB_OUTPUT, 'ready=' + (d.action === 'queue_merge') + '\n');
    summary('이슈 #' + issue + ' · ' + d.action + ' · ' + d.reason);
    if (d.reason === 'operation_uncertain' && /^[a-f0-9]{64}$/.test(d.target.reservation ?? ''))
      summary('미확정 예약 ID `' + d.target.reservation + '` · 외부 처리 결과를 먼저 확인하세요.');
    if (d.action === 'human') process.exitCode = 1;
    return;
  }
  requireThat(stage === 'develop' || stage === 'complete', 'mode', '실행 단계를 확인하세요.');
  const s = await run(rt, stage);
  const ready = s && ['waiting_merge', 'waiting_ci'].includes(s.status);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, 'ready=' + Boolean(ready) + '\n');
  if (!s) summary('이슈 #' + issue + ' · 새로 실행할 작업 없음');
  if (s?.status === 'ci_failed' || s?.status === 'failed') process.exitCode = 1;
}

main()
  .catch((error) => {
    const code =
      error instanceof Halt || error instanceof GithubUnavailable ? error.code : 'execution_error';
    console.error('자동화 실행 중단 · ' + code);
    summary('실행 중단 · ' + code + ' · 설정, 권한과 마지막 상태 기록을 확인하세요.');
    process.exitCode = 1;
  })
  .finally(() => console.log(JSON.stringify(counts.summary())));
