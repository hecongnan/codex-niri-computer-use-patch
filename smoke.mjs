import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const mode = process.argv[2] || 'ordinary';
// Opt-in test on a running Niri desktop. Only the temporary probe receives input.
assert.ok(['ordinary', 'dbus', 'systemd'].includes(mode));
const pkg = resolve(
  process.argv[3] || join(process.env.HOME, '.local/state/codex-desktop/background-launch'),
);
const base = join(pkg, 'opt/codex-desktop');
const plugin = join(base, 'resources/plugins/openai-bundled/plugins/unified-computer-use/scripts');
const { createHostBridgeServer } = await import(
  pathToFileURL(join(base, '.codex-linux/features/computer-use-linux/host-service.mjs'))
);
const { createNativeService } = await import(pathToFileURL(join(plugin, 'native-service.mjs')));
const { NiriSession } = await import(pathToFileURL(join(plugin, 'niri-session.mjs')));
const { installLinuxComputerUse } = await import(pathToFileURL(join(plugin, 'native-client.mjs')));
const tmp = mkdtempSync(join(process.env.XDG_RUNTIME_DIR, 'cuafocus-'));
const desktop = join(tmp, 'applications');
const app = 'org.example.CuaProbe' + process.pid;
const query = () => JSON.parse(execFileSync('niri', ['msg', '-j', 'windows']));
const focused = () => query().find((w) => w.is_focused)?.id;
const original = focused();
const events = spawn('niri', ['msg', '-j', 'event-stream'], { stdio: ['ignore', 'pipe', 'inherit'] });
let mapped,
  closed = false,
  ready = false,
  detected;
const changes = [];
createInterface({ input: events.stdout }).on('line', (line) => {
  const e = JSON.parse(line);
  if (e.WindowsChanged) ready = true;
  if (e.WindowFocusChanged) changes.push(e.WindowFocusChanged.id);
  const w = e.WindowOpenedOrChanged?.window;
  if (w?.app_id === app) {
    if (!mapped) detected = performance.now();
    mapped = w.id;
    if (w.is_focused) changes.push(w.id);
  }
  if (e.WindowClosed && e.WindowClosed.id === mapped) closed = true;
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
const signal = join(tmp, 'result');
const done = join(tmp, 'done');
try {
  assert.ok(original);
  // Passively verify the focused-process veto. Never dispatch input to a real user window.
  const live = new NiriSession(process.env.NIRI_SOCKET);
  try {
    await live.ready();
    const binding = live.bind(live.windows.get(String(original)));
    await assert.rejects(live.check(binding, true), /paused/);
    console.log('live focus guard OK');
  } finally {
    live.close();
  }
  mkdirSync(desktop);
  process.env.XDG_DATA_HOME = tmp;
  const helper = join(tmp, 'probe.py');
  writeFileSync(
    helper,
    `import tty,os,sys,time,select,json
tty.setraw(0)
os.write(1,b'CUA focus test\\r\\n\\033[?1002h\\033[?1006h')
deadline=time.monotonic()+18
buf=b''
while time.monotonic()<deadline and not os.path.exists(sys.argv[2]):
 if not select.select([0],[],[],0.05)[0]: continue
 buf=(buf+os.read(0,4096))[-4096:]
 flags=dict(text=b'cua-test' in buf,enter=b'\\r' in buf,click=b'\\x1b[<0;' in buf,drag=b'\\x1b[<32;' in buf,scroll=b'\\x1b[<65;' in buf or b'\\x1b[<64;' in buf)
 with open(sys.argv[1]+'.tmp','w') as f: json.dump(flags,f)
 os.replace(sys.argv[1]+'.tmp',sys.argv[1])
`,
  );
  const python = '/run/current-system/sw/bin/python3';
  const prefix =
    mode === 'systemd' ? '/run/current-system/sw/bin/systemd-run --user --quiet --collect -- ' : '';
  writeFileSync(
    join(desktop, app + '.desktop'),
    `[Desktop Entry]
Name=CUA focus test
Type=Application
Exec=${prefix}/etc/profiles/per-user/aurora/bin/kitty --config NONE --class ${app} --title CUA-Probe ${python} ${helper} ${signal} ${done}
DBusActivatable=${mode === 'dbus'}
StartupNotify=true
`,
  );
  for (let i = 0; i < 40 && !ready; i++) await sleep(30);
  assert.ok(ready);
  const start = performance.now();
  const initial = await list();
  const cold = performance.now() - start;
  const measures = [];
  for (let i = 0; i < 1000; i++) {
    const t = performance.now();
    await list();
    measures.push(performance.now() - t);
  }
  measures.sort((a, b) => a - b);
  console.log({ mode, cold, median: measures[500], p95: measures[950], windows: initial.length });
  check();
  globalThis.nodeRepl = { rpc: (name, input) => rpc(input), write: () => {}, emitImage: async () => {} };
  const cua = installLinuxComputerUse({});
  const launch = () => rpc({ method: 'launch_app', app });
  const t = performance.now();
  const auto = mode === 'dbus' ? await cua.getApp(app) : null;
  const w = await launch();
  const end = performance.now();
  await sleep(150);
  console.log(
    auto ? 'automatic getApp + AX ms' : 'launch ms',
    end - t,
    'relative to independent event ms',
    end - detected,
    'id',
    w.id,
    'focused',
    w.focused,
  );
  assert.equal(w.id, 'linux-window:' + mapped);
  assert.equal(w.focused, false);
  assert.equal((await launch()).id, w.id);
  assert.equal((await list()).filter((x) => x.displayName === app).length, 1);
  check();
  const target = auto ?? (await cua.getApp(mode === 'ordinary' ? app : { windowId: mapped }));
  const shot = await target.getScreenshot({ maxWidth: 320, format: 'jpeg', emit: false });
  assert.equal(shot[0], 255);
  const png = await target.getScreenshot({ emit: false });
  assert.equal(png[0], 137);
  console.log('AX, JPEG and PNG OK');
  check();
  await target.click([40, 40]);
  await target.drag([45, 50], [140, 70]);
  await target.scroll([80, 55], 'down', 1);
  await target.typeText('cua-test');
  await target.pressKey('Enter');
  await sleep(250);
  const flags = JSON.parse(readFileSync(signal, 'utf8'));
  console.log('received by test application', flags);
  assert.ok(Object.values(flags).every(Boolean));
  check();
  await target.toggleMaximize();
  await sleep(200);
  check();
  await target.toggleMaximize();
  await sleep(200);
  check();
  writeFileSync(done, '');
  for (let i = 0; i < 100 && !closed; i++) await sleep(30);
  assert.ok(closed);
  assert.ok(!(await list()).find((x) => x.id === w.id));
  await assert.rejects(target.typeText('blocked'), /No window matched|Stale|identity changed/);
  console.log('closed target blocked');
  check();
} finally {
  writeFileSync(done, '');
  await sleep(300);
  const final = focused();
  console.log('focus', original, final, 'changes', changes, 'mapped', mapped, 'closed', closed);
  events.kill();
  svc.shutdown();
  host.cleanup();
  rmSync(tmp, { recursive: true, force: true });
  assert.equal(final, original);
  assert.deepEqual(changes, []);
}
