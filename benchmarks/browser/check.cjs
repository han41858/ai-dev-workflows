// Only bundled fixture tests run in this controller. Both generated modules execute in Chromium.
const fs = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const { chromium } = require('/format/playwright-core');
const prettier = require('/format/prettier/index.cjs');
const job = JSON.parse(fs.readFileSync(0, 'utf8'));

async function run(browser, files, probe, authored) {
  const context = await browser.newContext({
    offline: true,
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(1500);
    await context.route('**/*', (route) => route.abort());
    await page.setContent(
      `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><main></main>`,
    );
    const source = stripTypeScriptTypes(files['src/view.ts']);
    await page.evaluate(async (source) => {
      const app = await import(
        URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      );
      await app.mount(document.querySelector('main'));
    }, source);
    if (!authored) {
      await probe(page);
      return 'pass';
    }
    return await page.evaluate(async (source) => {
      const test = await import(
        URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      );
      if (typeof test.default !== 'function') return 'invalid_test';
      let total = 0,
        failed = false;
      const assert = (value) => {
        total++;
        if (!value) {
          failed = true;
          throw new Error();
        }
      };
      try {
        await test.default(document.querySelector('main'), assert);
      } catch {
        return failed ? 'assertion' : 'invalid_test';
      }
      return failed ? 'assertion' : total ? 'pass' : 'invalid_test';
    }, probe);
  } catch (e) {
    return authored ? 'invalid_test' : e.code === 'ERR_ASSERTION' ? 'assertion' : 'exception';
  } finally {
    await context.close();
  }
}

async function check(browser, files, script, kind) {
  const authored = kind === 'candidate';
  const probes = authored
    ? [script]
    : (await import('data:text/javascript;base64,' + Buffer.from(script).toString('base64')))
        .default;
  const result = { tests: probes.length, pass: 0, code: 'pass' };
  for (const probe of probes) {
    let timer;
    try {
      const status = await Promise.race([
        run(browser, files, probe, authored),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('resource_limit'), 4500);
        }),
      ]);
      if (status === 'pass') result.pass++;
      else {
        result.code = status;
        if (kind === 'public')
          result.positions = [script.slice(0, script.indexOf(probe.toString())).split('\n').length];
        if (status === 'resource_limit') break;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return result;
}
async function execute() {
  const formatted = {};
  for (const [path, value] of Object.entries(job.changed)) {
    try {
      formatted[path] = await prettier.format(value, {
        filepath: path,
        singleQuote: true,
        printWidth: 100,
      });
    } catch (e) {
      if (!e.loc) throw e;
      return { syntax: e.loc.start.line };
    }
  }
  const browser = await chromium.launch({
    executablePath: '/format/chromium',
    env: { FONTCONFIG_PATH: '/format', LD_LIBRARY_PATH: '/format/lib', HOME: '/tmp' },
    args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox', '--no-zygote'],
    timeout: 8000,
  });
  try {
    const candidate = { ...job.base, ...formatted };
    const test = formatted['candidate.test.mjs'];
    const result = { formatted, public: await check(browser, candidate, job.public, 'public') };
    if (result.public.code !== 'pass') return result;
    result.acceptance = await check(browser, candidate, job.acceptance, 'acceptance');
    result.regression = await check(browser, candidate, job.regression, 'regression');
    if (test)
      result.authored = {
        final: await check(browser, candidate, test, 'candidate'),
        base: await check(browser, job.base, test, 'candidate'),
        mutant: await check(browser, { ...job.solution, ...job.mutant }, test, 'candidate'),
      };
    return result;
  } finally {
    await browser.close();
  }
}
execute()
  .then((result) => process.stdout.write(JSON.stringify(result)))
  .catch(() => {
    process.exitCode = 2;
  });
