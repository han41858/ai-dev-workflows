import assert from 'node:assert/strict';
import test from 'node:test';
import { browser53 } from './runner.ts';

test('Chromium에서 같은 검사로 초기 결함과 수정 후보를 구분한다', () => {
  const path = 'src/view.ts';
  const view = (text: string) =>
    `export function mount(root: HTMLElement) { root.textContent = '${text}'; }`;
  const fixture = {
    base: { [path]: view('old') },
    solution: { [path]: view('fixed') },
    mutant: {},
    public: 'export default [async page => { await page.locator("main").waitFor(); }]',
    acceptance: `
      import assert from 'node:assert/strict';
      export default [async page => assert.equal(await page.locator('main').innerText(), 'fixed')];
    `,
    regression: 'export default []',
  };
  const baseline = browser53(fixture, {});
  const candidate = browser53(fixture, fixture.solution);

  assert('public' in baseline && 'public' in candidate);
  assert.equal(baseline.public.code, 'pass');
  assert.equal(baseline.acceptance?.code, 'assertion');
  assert.equal(candidate.public.code, 'pass');
  assert.equal(candidate.acceptance?.code, 'pass');
  assert.equal(candidate.regression?.code, 'pass');
});
