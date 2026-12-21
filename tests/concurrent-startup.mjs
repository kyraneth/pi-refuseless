// Native CLI regression. Pass the Pi executable and the extension entry point.
// Uses the reported workload of 19 simultaneous starts; this is not a runtime cap.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [pi, extension] = process.argv.slice(2);
assert(pi && extension, 'Usage: node tests/concurrent-startup.mjs PI EXTENSION');
// Core requires a private ancestor chain (the host TMPDIR may be group-writable).
const dir = await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', 'refuseless-startup-'));
const agentDir = join(dir, 'agent');
await mkdir(agentDir);
await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ refuseless: { type: 'api_key', key: 'fixture-key' } }), { mode: 0o600 });
const id = 'deepseek-v4.1-flash-fast';
// `vision` is always present in live rows; its absence marks the vendor's fallback list.
const model = { id, abliterated: false, vision: false, context_length: 1048576 };
const other = { ...model, id: 'another-model' };
const store = join(agentDir, 'models-store.json');
const preload = join(dir, 'loopback.mjs');
await writeFile(preload, `
  const fetch = globalThis.fetch;
  const routeToFixture = (input, init) => {
    const url = new URL(input);
    if (url.origin !== 'https://api.refuseless.com') throw new Error('Unexpected external fetch');
    return fetch(new URL(url.pathname, process.env.FIXTURE_ORIGIN), {
      ...init, headers: { ...init?.headers, 'fixture-child': String(process.pid) },
    });
  };
  // Pi installs Undici globals at startup. Keep the fixture route when it does.
  Object.defineProperty(globalThis, 'fetch', { get: () => routeToFixture, set() {} });
`);
const concurrency = 19;
let requests = new Map();
let scenario = 'complete';
let released = false;
const adverse = [
  (res) => send(res, 200, { data: [other] }),
  (res) => send(res, 429, {}),
  (res) => send(res, 503, {}),
  (res) => send(res, 200, { data: [] }),
  (res) => send(res, 200, { data: [other, { id }] }),
  (res) => send(res, 200, { unexpected: true }),
  (res) => res.destroy(),
];
let received = 0;
function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
const server = createServer((req, res) => {
  if (req.url === '/v1/credits') return send(res, 200, { available: 1, balance: 1, reserved: 0 });
  if (req.url !== '/v1/models') return send(res, 404, {});
  received++;
  if (scenario === 'complete') return send(res, 200, { data: [model, other] });
  if (scenario === 'retired') return send(res, 200, { data: [other] });
  if (scenario === 'failed-force') return send(res, 503, { data: [other] });
  const pid = req.headers['fixture-child'];
  if (!requests.has(pid)) requests.set(pid, { index: requests.size, pending: [] });
  const { index, pending } = requests.get(pid);
  if (released || (index === 0 && requests.size === concurrency)) {
    return adverse[index % adverse.length](res);
  }
  pending.push(res);
  if (requests.size === concurrency) {
    for (const first of requests.values().next().value.pending.splice(0)) adverse[0](first);
  }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const start = (extra = [], command, expected = id) => new Promise((done, fail) => {
  const child = spawn(pi, [
    '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes',
    '--no-session', '--mode', 'rpc',
    '-e', resolve(extension), ...extra,
  ], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: dir, XDG_STATE_HOME: dir, TMPDIR: dir,
      // Otherwise jiti falls back to the system temp directory when TMPDIR equals cwd.
      JITI_RESPECT_TMPDIR_ENV: '1',
      PI_CODING_AGENT_DIR: agentDir, REFUSELESS_API_KEY: 'fixture-key',
      FIXTURE_ORIGIN: `http://127.0.0.1:${server.address().port}`,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    },
  });
  let stdout = '', stderr = '', selected = false, handled = !command, notification;
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    for (const line of stdout.split('\n').slice(0, -1)) {
      if (!line.startsWith('{')) continue;
      const message = JSON.parse(line);
      if (message.type === 'extension_ui_request' && message.method === 'notify') {
        notification = message.notifyType;
      }
      if (message.type === 'response' && message.command === 'set_model') {
        selected = message.success && message.data.id === expected && message.data.provider === 'refuseless';
        if (selected && command) child.stdin.write(JSON.stringify({ type: 'prompt', message: command }) + '\n');
        else child.stdin.end();
      }
      if (message.type === 'response' && message.command === 'prompt') {
        handled = message.success && message.data.disposition === 'handled';
        child.stdin.end();
      }
    }
    stdout = stdout.slice(stdout.lastIndexOf('\n') + 1);
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.on('error', fail);
  child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') fail(error); });
  child.on('close', (code) => done({ ok: code === 0 && selected && handled, code, stderr, notification }));
  // Cold --model lookup can precede session_start. Select from Pi's real
  // availability snapshot after that event, where registry readback exists.
  child.stdin.write(JSON.stringify({ type: 'set_model', provider: 'refuseless', modelId: expected }) + '\n');
});
try {
  const cold = await start();
  assert(cold.ok, JSON.stringify({ ...cold, received, dir }));
  const coldRequests = received;
  assert(coldRequests > 0, 'cold startup must fetch models');
  const offline = await start(['--offline']);
  assert(offline.ok, JSON.stringify(offline));
  assert.equal(received, coldRequests, 'offline startup must not fetch models');
  const healthy = await Promise.all(Array.from({ length: concurrency }, () => start()));
  const healthyResolved = healthy.filter((result) => result.ok).length;
  console.log(JSON.stringify({ healthyResolved, total: concurrency }));
  assert.equal(healthyResolved, concurrency, JSON.stringify(healthy.filter((r) => !r.ok)));
  const original = await readFile(store, 'utf8');
  scenario = 'adverse';
  const jobs = Array.from({ length: concurrency }, () => start());
  // Hold the other responses until one child has finished with the partial 200.
  // This exercises both direct replacement and what subsequent readers find on disk.
  const first = await Promise.race(jobs);
  const afterFirst = JSON.parse(await readFile(store, 'utf8')).refuseless.models.map((m) => m.id);
  released = true;
  for (const { index, pending } of requests.values()) {
    for (const res of pending.splice(0)) adverse[index % adverse.length](res);
  }
  const results = await Promise.all(jobs);
  assert.equal(requests.size, concurrency, 'all starts must reach the real loopback server');
  const missing = results.filter((r) => !r.ok && /^Error: Model .* not found\./m.test(r.stderr)).length;
  const changed = (await readFile(store, 'utf8')) !== original;
  const resolved = results.filter((r) => r.ok).length;
  console.log(JSON.stringify({ fixture: dir, resolved, total: concurrency, missing, changed, firstResolved: first.ok, afterFirst }));
  assert.equal(resolved, concurrency, JSON.stringify(results.filter((r) => !r.ok)));
  assert.equal(changed, false, 'adverse responses changed the last known-good catalogue');

  scenario = 'failed-force';
  const failed = await start([], '/refuseless refresh');
  assert(failed.ok && failed.notification === 'warning', JSON.stringify(failed));
  assert.equal(await readFile(store, 'utf8'), original, 'failed forced refresh changed the store');
  scenario = 'retired';
  const forced = await start([], '/refuseless refresh');
  // Removal is named on screen as a warning.
  assert(forced.ok && forced.notification === 'warning', JSON.stringify(forced));
  assert.deepEqual(JSON.parse(await readFile(store, 'utf8')).refuseless.models.map((m) => m.id), [other.id]);
  const restarted = await start(['--offline'], undefined, other.id);
  assert(restarted.ok, JSON.stringify(restarted));
  console.log('Native forced refresh: error preserved store; successful retirement persisted across offline restart.');
} finally {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
}
