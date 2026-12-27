import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
const mode = process.argv[2] || 'phase2';
const pkg = resolve(
  process.argv[3] || join(process.env.HOME, '.local/state/codex-desktop/background-launch'),
);
const base = join(pkg, 'opt/codex-desktop');
const plugin = join(base, 'resources/plugins/openai-bundled/plugins/unified-computer-use/scripts');
const { createHostBridgeServer } = await import(
  pathToFileURL(join(base, '.codex-linux/features/computer-use-linux/host-service.mjs'))
);
const { createNativeService } = await import(pathToFileURL(join(plugin, 'native-service.mjs')));

const { installLinuxComputerUse } = await import(pathToFileURL(join(plugin, 'native-client.mjs')));
const tmp = mkdtempSync(join(process.env.XDG_RUNTIME_DIR, 'cuafocus-'));
const desktop = join(tmp, 'applications');
const labels = mode === 'stress' ? ['a', 'b', 'c', 'd'] : ['a', 'b'];
const names = labels.map((x) => 'org.example.cua' + process.pid + x + (x === 'd' ? '.remote-viewer' : ''));
const query = () => JSON.parse(execFileSync('niri', ['msg', '-j', 'windows']));
const focused = () => query().find((w) => w.is_focused)?.id;
const original = focused();
const events = spawn('niri', ['msg', '-j', 'event-stream'], { stdio: ['ignore', 'pipe', 'inherit'] });
let mapped = new Set(),
  closed = new Set(),
  ready = false;
const changes = [];
createInterface({ input: events.stdout }).on('line', (line) => {
  const e = JSON.parse(line);
  if (e.WindowsChanged) ready = true;
  if (e.WindowFocusChanged) changes.push(e.WindowFocusChanged.id);
  const w = e.WindowOpenedOrChanged?.window;
  if (names.includes(w?.app_id)) {
    mapped.add(w.id);
    if (w.is_focused) changes.push(w.id);
  }
  if (e.WindowClosed && mapped.has(e.WindowClosed.id)) closed.add(e.WindowClosed.id);
});
const command = join(plugin, '../bin/codex-computer-use-linux');
const socketPath = join(tmp, 'bridge.sock');
const stat = readFileSync('/proc/self/stat', 'utf8');
const host = await createHostBridgeServer({
  socketPath,
  backendPath: command,
  backendModulePath: join(plugin, 'native-backend-service.mjs'),
  ownerPid: process.pid,
  ownerStartTime: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
  token: randomUUID(),
});
const svc = createNativeService({ connect: () => createConnection(socketPath), timeoutMs: 20000 });
const rpc = (input) => svc.handleRpc(input);
const list = () => rpc({ method: 'list_apps' });
const check = () => {
  assert.equal(focused(), original);
  assert.deepEqual(changes, []);
};
const stamp = (fn) => async () => {
  const t = performance.now();
  await fn();
  return performance.now() - t;
};
const report = { mode };
async function bench(name, fn, n = 5) {
  const times = [];
  for (let i = 0; i < n; i++) times.push(await stamp(fn)());
  times.sort((a, b) => a - b);
  report[name] = +times[Math.floor(times.length / 2)].toFixed(3);
  console.log(name, report[name]);
}

const texts = labels.map((l) => l.repeat(32));
const results = () => labels.map((l) => JSON.parse(readFileSync(join(tmp, 'result-' + l), 'utf8')));
const expected = labels.map(() => '');
function plan(i, text) {
  expected[i] += text;
  writeFileSync(join(tmp, 'expected-' + labels[i]), expected[i]);
}
async function verify() {
  for (let i = 0; i < 100; i++) {
    if (labels.every((l) => existsSync(join(tmp, 'result-' + l))) && results().every((r) => r.exact)) return;
    await sleep(20);
  }
  console.log(
    'actual',
    results(),
    'expected sizes',
    expected.map((x) => x.length),
  );
  throw Error('Wrong input contents');
}
const fixture = join(fileURLToPath(new URL('.', import.meta.url)), 'probe.py');
const python = resolve(process.argv[4]);
try {
  assert.ok(original);
  mkdirSync(desktop);
  process.env.XDG_DATA_HOME = tmp;
  if (mode === 'phase1') delete process.env.NO_AT_BRIDGE;
  for (let i = 0; i < labels.length; i++) {
    plan(i, '');
    writeFileSync(
      join(desktop, names[i] + '.desktop'),
      `[Desktop Entry]
Type=Application
Name=CUA sample ${i}
Exec=${python} ${fixture} ${names[i]} ${labels[i]} ${tmp}
StartupNotify=true
`,
    );
  }
  for (let i = 0; i < 40 && !ready; i++) await sleep(30);
  assert.ok(ready);
  check();
  for (const app of names) {
    const info = await rpc({ method: 'launch_app', app });
    assert.equal(info.focused, false);
    console.log('launched', app, info.id);
  }
  await sleep(600);
  check();
  globalThis.nodeRepl = { rpc: (name, input) => rpc(input), write: () => {}, emitImage: async () => {} };
  const cua = installLinuxComputerUse({});
  const targets = await Promise.all(names.map((app) => cua.getApp(app)));
  const [a, b] = targets;
  const ax = async (target) => JSON.parse(await target.getAXState({ emit: false, disableDiffing: true }));
  const initial = await ax(a);
  console.log(
    'AX',
    initial.accessibility_tree?.length,
    initial.accessibility_error,
    initial.window_context?.app_id,
  );
  if (mode !== 'phase1') assert.ok(initial.accessibility_tree?.some((n) => n.name === 'Input a'));
  if (mode === 'stress') {
    for (let i = 0; i < 3; i++) {
      const reads = await Promise.all(
        targets.map((t) =>
          t.getAXStateAndScreenshot({ maxWidth: 320, format: 'jpeg', emit: false, disableDiffing: true }),
        ),
      );
      for (const [j, r] of reads.entries()) {
        assert.equal(r.screenshot[0], 255);
        assert.ok(JSON.parse(r.state).accessibility_tree.some((n) => n.name === 'Input ' + labels[j]));
      }
    }
    await Promise.all(
      targets.map(async (t, i) => {
        const payload = i === 3 ? 'remoteviewer1234567890' : (labels[i] + '0123456789').repeat(60);
        plan(i, payload);
        const elapsed = await stamp(() => t.typeText(payload))();
        console.log('input', labels[i], payload.length, elapsed);
      }),
    );
    await verify();
    const delta = JSON.parse(await a.getAXState({ emit: false, changesOnly: true }));
    assert.ok(delta.accessibility_tree_delta.changed.some((n) => n.text?.content === expected[0]));
    const partial = JSON.parse(await b.getAXState({ emit: false, maxNodes: 2, disableDiffing: true }));
    assert.ok(partial.accessibility_truncated && partial.accessibility_tree.length <= 2);
    console.log('four-window stress, chunked text, pacing, AX delta and limits verified', results());
    check();
  } else {
    for (const t of targets) await t.getScreenshot({ emit: false });
    await bench('png', () => a.getScreenshot({ emit: false }));
    await bench('preview', () => a.getScreenshot({ maxWidth: 320, format: 'jpeg', emit: false }));
    await bench('ax', () => ax(a));
    await bench(
      'serialAX',
      async () => {
        await ax(a);
        await ax(b);
      },
      3,
    );
    await bench('parallelAX', () => Promise.all(targets.map(ax)), 3);
    await bench(
      'combo',
      () => a.getAXStateAndScreenshot({ maxWidth: 320, format: 'jpeg', emit: false, disableDiffing: true }),
      3,
    );
    await bench(
      'parallelPreview',
      () => Promise.all(targets.map((t) => t.getScreenshot({ maxWidth: 320, format: 'jpeg', emit: false }))),
      3,
    );
    check();
    await bench(
      'text32',
      async () => {
        plan(0, texts[0]);
        await a.typeText(texts[0]);
      },
      5,
    );
    const sequence = 'abcdefghijklmno';
    await bench(
      'burst15',
      async () => {
        const burst = [];
        for (const c of sequence)
          for (const [i, t] of targets.entries()) {
            const char = i === 0 ? c : c.toUpperCase();
            plan(i, char);
            burst.push(t.typeText(char));
          }
        await Promise.all(burst);
      },
      5,
    );
    await verify();
    await Promise.all(
      targets.map((t, i) => {
        const tail = '中文' + labels[i];
        plan(i, tail);
        return t.typeText(tail);
      }),
    );
    await verify();
    check();
    const after = await Promise.all(targets.map(ax));
    console.log(
      'results',
      results(),
      'AX content matches',
      after.map((v, i) => v.accessibility_tree?.some((n) => n.text?.content === expected[i])),
    );
    if (mode !== 'phase1') {
      for (const [i, v] of after.entries())
        assert.ok(v.accessibility_tree.some((n) => n.text?.content === expected[i]));
      const region = await a.getScreenshot({ emit: false, region: { x: 10, y: 15, width: 180, height: 60 } });
      assert.equal(Buffer.from(region).readUInt32BE(16), 180);
      assert.equal(Buffer.from(region).readUInt32BE(20), 60);
      await assert.rejects(
        a.getScreenshot({ emit: false, region: { x: 10000, y: 0, width: 10, height: 10 } }),
      );
      console.log('ROI verified');
    }
  }
} finally {
  writeFileSync(join(tmp, 'stop'), '');
  for (let i = 0; i < 60 && closed.size < mapped.size; i++) await sleep(50);
  await sleep(150);
  const final = focused();
  console.log({ original, final, changes, mapped, closed });
  events.kill();
  svc.shutdown();
  host.cleanup();
  rmSync(tmp, { recursive: true, force: true });
  assert.equal(final, original);
  assert.deepEqual(changes, []);
  assert.equal(closed.size, mapped.size);
}
console.log(JSON.stringify(report));
