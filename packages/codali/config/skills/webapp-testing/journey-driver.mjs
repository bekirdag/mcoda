// journey-driver.mjs: drive headless Chrome over its debugging protocol.
// No dependencies; Node 20 or newer. Copy it into the project's test folder.
// It records every console error, uncaught exception, HTTP 4xx/5xx response
// and failed request; page.step() fails a step that produced one, or that
// leaves a visible form control without an accessible name.
// Page methods: goto, reload, step(name, run, { allow, labels }), click, type,
// text, waitForSelector, waitForText, waitFor (any expression), evaluate,
// screenshot, unlabelledControls, problems. A wait that fails reports what the
// page shows. In allow, list what the step expects: an HTTP status, or a RegExp
// for one entry: "STATUS METHOD URL" (a response, e.g. /^401 GET \S+\/api\/me$/),
// "network METHOD URL ERROR", "console TEXT" or "exception TEXT".
// Requests to public internet hosts (a CDN font in an offline sandbox)
// are reported as kind "external" in problems() and on the PASS line, but do
// not fail a step.
//
// Usage (one run_shell call; every role gets a reload-then-act step):
//   import { launch, startServer } from './journey-driver.mjs';
//   const server = await startServer('node', ['server/index.js'], { url: 'http://127.0.0.1:3000/health', env: { PORT: '3000' } });
//   let page, failed = false;
//   const step = (name, run, options) => page.step(name, run, options).catch(() => { failed = true; });
//   try {
//     page = await launch();
//     await step('admin signs in', async () => { await page.goto('http://127.0.0.1:3000/');
//       await page.type('#email', 'a@example.test'); await page.click('button[type=submit]'); await page.waitForText('Dashboard');
//     }, { allow: [/^401 GET \S+\/api\/me$/] });
//     await step('after a reload, admin creates a project', async () => { await page.reload();
//       await page.type('#name', 'Apollo'); await page.click('#create'); await page.reload(); await page.waitForText('Apollo'); });
//   } finally { try { await page?.close(); } finally { server.kill(); } }
//   process.exit(failed ? 1 : 0);
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Start the app and wait until `url` answers. Kill the returned process when done. */
export async function startServer(command, args, { url, env = {}, ms = 20000 } = {}) {
  const proc = spawn(command, args, { stdio: 'inherit', env: { ...process.env, ...env } });
  let spawnError;
  proc.once('error', err => { spawnError = err; });
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (proc.exitCode !== null || proc.signalCode) throw new Error('Server exited before it answered');
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
        await response.body?.cancel();
        return proc;
      } catch {}
      await sleep(100);
    }
    throw new Error(`Server not reachable at ${url}`);
  } catch (err) { proc.kill(); throw err; }
}

/** Launch Chrome and return page controls. Every wait fails with a clear message. */
export async function launch({ chrome = process.env.CHROME_BIN } = {}) {
  const problems = [], methods = new Map(), loads = [];
  const appOrigins = new Set();
  const originOf = url => { try { return new URL(url).origin; } catch { return undefined; } };
  // Only public internet hosts are remote. The app's own origins (every page it
  // served or the journey opened), loopback, private networks and single-label
  // or local names (a compose service such as http://api:3000) are the app.
  const localHost = host => /^(?:localhost|0\.0\.0\.0|127(?:\.\d+){3}|10(?:\.\d+){3}|192\.168(?:\.\d+){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}|169\.254(?:\.\d+){2})$/.test(host)
    || /^\[(?:::1?|f[cd][0-9a-f]*:.*|fe80:.*)\]$/i.test(host) || !host.includes('.') || /\.(?:local|localhost|internal|lan|home\.arpa|test)$/i.test(host);
  const remote = url => { try { const u = new URL(url);
    return /^https?:$/.test(u.protocol) && !appOrigins.has(u.origin) && !localHost(u.hostname); } catch { return false; } };
  const record = problem => problems.push({ ...problem,
    ...(problem.url && /^(?:http|network)$/.test(problem.kind) && remote(problem.url) ? { kind: 'external', was: problem.kind } : {}),
    at: Date.now() });
  const events = {
    'Page.loadEventFired': () => loads.splice(0).forEach(r => r()),
    'Page.frameNavigated': p => { const origin = !p.frame.parentId && originOf(p.frame.url); if (origin && origin !== 'null') appOrigins.add(origin); },
    'Network.requestWillBeSent': p => methods.set(p.requestId, { method: p.request.method, url: p.request.url }),
    'Network.responseReceived': p => { const { status, url } = p.response;
      if (status >= 400 && !/\/favicon\.ico(?:$|\?)/.test(url)) record({ kind: 'http', status, method: methods.get(p.requestId)?.method ?? 'GET', url }); },
    'Network.loadingFailed': p => { if (!p.canceled) record({ kind: 'network', ...methods.get(p.requestId), error: p.errorText }); },
    'Runtime.consoleAPICalled': p => { if (p.type === 'error' || p.type === 'assert')
      record({ kind: 'console', text: p.args.map(a => a.value ?? a.description ?? '').join(' ') }); },
    'Runtime.exceptionThrown': p => record({ kind: 'exception', text: p.exceptionDetails.exception?.description || p.exceptionDetails.text }),
  };
  // Chrome reads NUL-delimited CDP messages on fd 3 and replies on fd 4.
  // The inherited pipes belong to this child alone and work on Node 20 and 22.
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'journey-'));
  const flags = ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
    '--remote-debugging-pipe', `--user-data-dir=${dir}`, 'about:blank'];
  let proc, exited, sessionId, connectionError;
  const pending = new Map();
  let id = 0;
  const fail = error => {
    connectionError = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  const close = async () => {
    try {
      if (proc && proc.exitCode === null && !proc.signalCode) {
        if (connectionError) proc.kill();
        else proc.stdio[3].end(JSON.stringify({ id: ++id, method: 'Browser.close' }) + '\0');
        const timer = setTimeout(() => proc.kill('SIGKILL'), 3000);
        try { await exited; } finally { clearTimeout(timer); }
      }
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    if (connectionError) { reject(connectionError); return; }
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`No response to ${method}`)); }, 15000);
    pending.set(requestId, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    proc.stdio[3].write(JSON.stringify({ id: requestId, method, params, sessionId }) + '\0');
  });
  try {
    for (const bin of [chrome, 'google-chrome', 'chromium', 'chromium-browser'].filter(Boolean)) {
      const candidate = spawn(bin, flags, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
        env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir } });
      if (await new Promise(resolve => {
        candidate.once('error', () => resolve(false));
        candidate.once('spawn', () => resolve(true));
      })) { proc = candidate; break; }
    }
    if (!proc) throw new Error('No Chrome or Chromium executable found');
    exited = new Promise(resolve => proc.once('exit', resolve));
    proc.stdio[3].on('error', fail);
    proc.stdio[4].on('error', fail).once('end', () => fail(new Error('Chrome debugging pipe closed')));
    let partial = '';
    proc.stdio[4].setEncoding('utf8').on('data', chunk => {
      const frames = (partial + chunk).split('\0');
      partial = frames.pop();
      for (const frame of frames) {
        const msg = JSON.parse(frame);
        const request = pending.get(msg.id);
        if (request) {
          pending.delete(msg.id);
          if (msg.error) request.reject(new Error(msg.error.message)); else request.resolve(msg.result);
        } else if (sessionId && msg.sessionId === sessionId) events[msg.method]?.(msg.params);
      }
    });
    const { targetInfos } = await cdp('Target.getTargets');
    const target = targetInfos.find(t => t.type === 'page') ?? await cdp('Target.createTarget', { url: 'about:blank' });
    ({ sessionId } = await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
    await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Network.enable');
  } catch (err) { await close(); throw err; }
  // Resolves on the next load event, so a reload never sees the old page as loaded.
  const load = async (what, start) => {
    let timer;
    const loaded = new Promise((res, rej) => { loads.push(res); timer = setTimeout(() => rej(new Error(`Timed out waiting for ${what}`)), 10000); });
    loaded.catch(() => {});
    try {
      const result = await start();
      if (result?.errorText) throw new Error(`${what} failed: ${result.errorText}`);
      // A same-document navigation (a hash route) fires no load event.
      if (result && 'frameId' in result && !result.loaderId) return;
      await loaded;
    } finally { clearTimeout(timer); }
  };
  const evaluate = async expression => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expression, what = expression, ms = 5000) => {
    for (const end = Date.now() + ms; ;) {
      const value = await evaluate(expression).catch(() => undefined);
      if (value) return value;
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}; page shows: ${String(await evaluate('document.body?.innerText ?? ""').catch(() => '')).slice(0, 300)}`);
      await sleep(50);
    }
  };
  const q = s => `document.querySelector(${JSON.stringify(s)})`;
  // Visible inputs, selects and textareas with no label[for], wrapping label,
  // aria-label, aria-labelledby or title. Returns a short selector for each.
  const unlabelledControls = () => evaluate(`[...document.querySelectorAll('input, select, textarea')].filter(e =>
    !['hidden', 'submit', 'button', 'reset', 'image'].includes(e.type) && e.getClientRects().length
    && ![...(e.labels ?? [])].some(l => l.innerText.trim()) && !e.getAttribute('aria-label')?.trim() && !e.title.trim()
    && !(e.getAttribute('aria-labelledby') ?? '').split(/\\s+/).some(i => document.getElementById(i)?.innerText.trim())
  ).map(e => e.tagName.toLowerCase() + (e.id ? '#' + e.id : e.name ? '[name=' + e.name + ']' : ''))`);
  const describe = p => p.kind === 'http' ? `${p.method} ${p.url} returned ${p.status}`
    : p.kind === 'network' ? `${p.method} ${p.url} failed: ${p.error}`
    : p.kind === 'external' ? `${p.method} ${p.url} ${p.error ? 'failed: ' + p.error : 'returned ' + p.status}` : `${p.kind} error: ${p.text}`;
  const entry = p => p.kind === 'http' ? `${p.status} ${p.method} ${p.url}` : p.kind === 'network' ? `network ${p.method} ${p.url} ${p.error}`
    : p.kind === 'external' ? `external ${p.method} ${p.url} ${p.error ?? p.status}` : `${p.kind} ${p.text}`;
  return {
    cdp, evaluate, waitFor, unlabelledControls,
    /** Everything recorded since launch: { kind: http|network|console|exception, ... }. */
    problems: () => [...problems],
    goto: url => { const origin = originOf(url); if (origin && origin !== 'null') appOrigins.add(origin); return load(`load of ${url}`, () => cdp('Page.navigate', { url })); },
    /** Reload the current page (the session cookie stays), then wait for the load. */
    reload: () => load('reload', () => cdp('Page.reload', { ignoreCache: true })),
    /** Run one scenario step. It fails on a console error, uncaught exception,
     * failed request or 4xx/5xx response during the step and on unlabelled
     * controls. List what the step expects in allow (see the header). */
    step: async (name, run, { allow = [], labels = true } = {}) => {
      const start = problems.length;
      const expected = p => p.kind === 'external' || allow.some(a => a instanceof RegExp ? a.test(entry(p)) : p.kind === 'http' && a === p.status);
      const unexpected = () => problems.slice(start).filter(p => !expected(p)).map(describe).join('; ');
      const external = () => problems.slice(start).filter(p => p.kind === 'external').map(describe);
      try {
        await run(); await sleep(300);
        if (unexpected()) throw new Error(unexpected());
        const unlabelled = labels ? await unlabelledControls() : [];
        if (unlabelled.length) throw new Error(`form controls without a label: ${unlabelled.join(', ')}`);
        console.log(`PASS ${name}${external().length ? ` (other origins not reached: ${external().join('; ')})` : ''}`);
      } catch (error) {
        // A wait that timed out often hides the refused request behind it.
        const seen = unexpected();
        if (seen && !error.message.includes(seen)) error.message += `; during this step: ${seen}`;
        console.log(`FAIL ${name}: ${error.message}`); throw error;
      }
    },
    waitForSelector: (s, ms) => waitFor(`!!${q(s)}`, `selector ${s}`, ms),
    waitForText: (t, ms) => waitFor(`!!document.body && document.body.innerText.includes(${JSON.stringify(t)})`, `text "${t}"`, ms),
    click: async s => { await waitFor(`!!${q(s)}`, `selector ${s}`); await evaluate(`${q(s)}.click()`); },
    // Sets the value the way a framework expects, then fires input and change.
    type: async (s, text) => {
      await waitFor(`!!${q(s)}`, `selector ${s}`);
      await evaluate(`(() => { const e = ${q(s)}; e.focus();
        const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value')?.set;
        set ? set.call(e, ${JSON.stringify(text)}) : (e.value = ${JSON.stringify(text)});
        e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    },
    text: (s = 'body') => evaluate(`${q(s)}?.innerText ?? ''`),
    screenshot: async () => Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'),
    close,
  };
}
