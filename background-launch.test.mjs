import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNativeBackendService } from './native-backend-service.mjs';
import { NiriSession } from './niri-session.mjs';

const editor = { id: 9, app_id: 'org.test.Editor', pid: 90, is_focused: false };
const user = { id: 1, app_id: 'user', pid: 10, is_focused: true };
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await sleep(5);
  }
  assert.fail('Timed out waiting for event');
}

async function fixture(t, windows = [user, editor]) {
  const root = mkdtempSync(join(tmpdir(), 'cua-'));
  const socket = join(root, 'niri.wayland-1.123.sock');
  const f = { windows, requests: [], report: join(root, 'report'), start: 1 };
  const server = createServer((client) => {
    client.on('error', () => {});
    const send = (obj) => client.write(JSON.stringify(obj) + '\n');
    const reader = createInterface({ input: client });
    reader.on('error', () => {});
    reader.once('line', (line) => {
      const q = JSON.parse(line);
      f.requests.push(q);
      if (q === 'EventStream') {
        f.stream = client;
        f.emit = send;
        send({ Ok: 'Handled' });
        send({ WindowsChanged: { windows: f.windows } });
      } else if (q === 'Windows') send({ Ok: { Windows: f.windows } });
      else if (q.AgentInput?.window_id === 0)
        send({ Err: f.unsupported ? 'Unknown request' : 'no window with id 0' });
      else if (q.AgentInput && !f.unsupported) {
        if (f.drop) client.destroy();
        else send({ Ok: 'Handled' });
      } else send({ Err: 'Unsupported' });
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  const session = (f.session = new NiriSession(socket, {
    startTime: () => f.start,
    owns: (pid, token) => pid === 90 && JSON.parse(readFileSync(f.report, 'utf8')).token === token,
  }));
  const svc = createNativeBackendService({ session, command: '/no-generic-fallback' });
  f.rpc = (input) => svc.handleRpc(input);
  f.list = () => f.rpc({ method: 'list_apps' });
  f.launch = () => f.rpc({ method: 'launch_app', app: editor.app_id });
  f.input = (b, method = 'type_text', params = { text: 'ok' }) =>
    f.rpc({ method, app: 'linux-window:9', binding: b.key, params });
  const saved = process.env;
  process.env = {
    ...saved,
    XDG_DATA_HOME: root,
    XDG_RUNTIME_DIR: root,
    PATH: root,
    REPORT: f.report,
    XDG_ACTIVATION_TOKEN: 'old',
    DESKTOP_STARTUP_ID: 'old',
  };
  delete process.env.NIRI_AGENT_LAUNCH;
  delete process.env.CODEX_COMPUTER_USE_NIRI_AGENT;
  mkdirSync(join(root, 'applications'));
  f.desktop = join(root, 'applications', editor.app_id + '.desktop');
  f.entry = (body) =>
    writeFileSync(f.desktop, '[Desktop Entry]\nName=Test\nType=Application\n' + body + '\n');
  f.entry('Exec=editor');
  writeFileSync(
    join(root, 'gio'),
    `#!${process.execPath}
    const fs=require('node:fs');
    const [action,file]=process.argv.slice(2);
    const {REPORT,NIRI_AGENT_LAUNCH,XDG_ACTIVATION_TOKEN,DESKTOP_STARTUP_ID,CUA_LAUNCH_ID,FAIL}=process.env;
    fs.writeFileSync(REPORT,JSON.stringify({action,file,text:fs.readFileSync(file,'utf8'),
      NIRI_AGENT_LAUNCH,XDG_ACTIVATION_TOKEN,DESKTOP_STARTUP_ID,token:CUA_LAUNCH_ID}));
    if(FAIL)process.exit(1);
  `,
    { mode: 0o700 },
  );
  t.after(() => {
    process.env = saved;
    svc.shutdown();
    f.stream?.destroy();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  await f.list();
  return f;
}

for (const [label, entry, expected] of [
  ['ordinary', 'Exec=editor %U', null],
  ['D-Bus', 'Exec=editor %U\nDBusActivatable=true', 'DBusActivatable=false'],
  [
    'systemd',
    'Exec=/run/current-system/sw/bin/systemd-run --user --quiet -- editor %F',
    'systemd-run --user --setenv=NIRI_AGENT_LAUNCH=1 --setenv=CUA_LAUNCH_ID=',
  ],
]) {
  test(label + ' launch verifies origin and ignores another same-app window', async (t) => {
    const f = await fixture(t, [user]);
    f.entry(entry);
    const original = readFileSync(f.desktop, 'utf8');
    const launch = f.launch();
    await until(() => f.session.waiters.size === 1);
    for (const w of [{ ...editor, id: 8, pid: 80 }, editor]) {
      f.windows.push(w);
      f.emit({ WindowOpenedOrChanged: { window: w } });
    }
    assert.equal((await launch).id, 'linux-window:9');
    const r = JSON.parse(readFileSync(f.report, 'utf8'));
    assert.equal(r.NIRI_AGENT_LAUNCH, '1');
    assert.ok(r.token);
    assert.equal(r.XDG_ACTIVATION_TOKEN, undefined);
    assert.equal(r.DESKTOP_STARTUP_ID, undefined);
    assert.equal(process.env.XDG_ACTIVATION_TOKEN, 'old');
    assert.equal(process.env.NIRI_AGENT_LAUNCH, undefined);
    assert.equal(readFileSync(f.desktop, 'utf8'), original);
    if (expected) {
      assert.ok(r.text.includes(expected));
      assert.equal(existsSync(r.file), false);
    } else assert.equal(r.file, f.desktop);
    assert.equal(f.requests.filter((q) => q === 'Windows').length, 1);
  });
}

test('reuse by StartupWMClass without triggering gio', async (t) => {
  const f = await fixture(t, [user, { ...editor, app_id: 'Editor' }]);
  f.entry('Exec=editor\nStartupWMClass=Editor');
  assert.equal((await f.launch()).id, 'linux-window:9');
  assert.equal(existsSync(f.report), false);
});
test('failed launch cleans up and does not retry', async (t) => {
  const f = await fixture(t, [user]);
  f.entry('Exec=editor\nDBusActivatable=true');
  process.env.FAIL = '1';
  await assert.rejects(f.launch(), /gio failed/);
  assert.equal(existsSync(JSON.parse(readFileSync(f.report, 'utf8')).file), false);
});
test('event cache handles updates and close with no polling', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 100; i++) await f.list();
  f.emit({ WindowFocusChanged: { id: 9 } });
  await until(() => f.session.windows.get('9').is_focused);
  assert.deepEqual(
    (await f.list()).map((w) => w.focused),
    [false, true],
  );
  f.emit({ WindowClosed: { id: 9 } });
  await until(() => f.session.windows.size === 1);
  assert.equal((await f.list()).length, 1);
  assert.deepEqual(f.requests, ['EventStream']);
});
test('refuses ambiguous apps and missing bindings', async (t) => {
  const f = await fixture(t, [user, editor, { ...editor, id: 22 }]);
  await assert.rejects(f.launch(), /Multiple/);
  await assert.rejects(f.input({}), /missing/);
  await assert.rejects(f.rpc({ method: 'press_key', params: { key: 'Enter' } }), /target/);
  assert.deepEqual(f.requests, ['EventStream']);
});
test('live focus check overrides stale cached focus, including sibling windows', async (t) => {
  const f = await fixture(t);
  const b = f.session.bind(editor);
  for (const windows of [[{ ...editor, is_focused: true }], [editor, { ...user, pid: 90 }], [editor]]) {
    f.windows = windows;
    await assert.rejects(f.input(b), /paused/);
  }
  assert.ok(f.requests.every((x) => typeof x === 'string'));
});
test('PID reuse, app changes and replaced processes invalidate input', async (t) => {
  const f = await fixture(t);
  const b = f.session.bind(editor);
  for (const change of [{ pid: 81 }, { app_id: 'different' }, {}]) {
    f.windows = [user, { ...editor, ...change }];
    if (!Object.keys(change).length) f.start++;
    await assert.rejects(f.input(b), /identity/);
  }
  assert.ok(f.requests.every((x) => typeof x === 'string'));
});
test('reconnect refreshes state, invalidates old handles even for identical IDs', async (t) => {
  const f = await fixture(t);
  const b = f.session.bind(editor);
  f.stream.destroy();
  await until(() => !f.session.connection);
  assert.equal((await f.list()).length, 2);
  const next = f.session.bind(editor);
  assert.notEqual(b.key, next.key);
  await assert.rejects(f.input(b), /Stale/);
  await f.input(next, 'press_key', { key: 'Ctrl+Shift+P' });
  assert.deepEqual(
    f.requests.at(-1).AgentInput.events.map((e) => e.Key.keycode),
    [29, 42, 25, 25, 42, 29],
  );
});
test('no input or screenshot fallback, no replay after lost reply', async (t) => {
  const f = await fixture(t);
  const b = f.session.bind(editor);
  f.unsupported = true;
  await assert.rejects(f.input(b), /Unsupported/);
  await assert.rejects(f.input(b, 'screenshot', {}), /Unsupported/);
  f.unsupported = false;
  f.drop = true;
  await assert.rejects(f.input(b), /no replay/);
  assert.equal(f.requests.filter((x) => x.AgentInput).length, 2);
  assert.equal(f.requests.filter((x) => x.AgentScreenshot).length, 1);
  assert.ok(!f.requests.some((x) => x.Action));
});
test('unpatched compositor cannot trigger gio', async (t) => {
  const f = await fixture(t, [user]);
  f.unsupported = true;
  await assert.rejects(f.launch(), /unavailable/);
  assert.equal(existsSync(f.report), false);
});
test('unsupported or absolute input cannot fall back to foreground', async (t) => {
  const f = await fixture(t);
  const b = f.session.bind(editor);
  b.geometry = { width: 100, height: 100, scale: 1, geometry_x: 0, geometry_y: 0 };
  await assert.rejects(f.input(b, 'press_key', { key: 'bogus' }), /Unsupported/);
  await assert.rejects(f.input(b, 'click', { relative: false, x: 10, y: 10 }), /relative/);
  await assert.rejects(f.input(b, 'click', { relative: true, x: 100, y: 12 }), /outside/);
  assert.ok(!f.requests.some((q) => q.AgentInput || q.Action));
});

test('paced text stops between characters when the user takes focus', async (t) => {
  const remote = { ...editor, app_id: 'remote-viewer' };
  const f = await fixture(t, [user, remote]);
  const b = f.session.bind(remote);
  const pending = f.input(b);
  await until(() => f.requests.some((q) => q.AgentInput));
  f.windows = [{ ...remote, is_focused: true }];
  await assert.rejects(pending, /paused/);
  assert.equal(f.requests.filter((q) => q.AgentInput).length, 1);
});
test('a closed and reopened ID cannot inherit a previous binding', async (t) => {
  const f = await fixture(t);
  const old = f.session.bind(editor);
  f.emit({ WindowClosed: { id: 9 } });
  f.emit({ WindowOpenedOrChanged: { window: editor } });
  await until(() => !f.session.bindings.has('9') && f.session.windows.has('9'));
  const current = f.session.bind(editor);
  assert.notEqual(current.key, old.key);
  await assert.rejects(f.input(old), /Stale/);
  assert.ok(!f.requests.some((q) => q.AgentInput));
});
test('disable switch blocks all interaction paths', async (t) => {
  const f = await fixture(t);
  const b = f.session.bind(editor);
  process.env.CODEX_COMPUTER_USE_NIRI_AGENT = '0';
  for (const method of ['type_text', 'click', 'drag', 'scroll', 'press_key', 'screenshot', 'toggle_maximize'])
    await assert.rejects(f.input(b, method, {}), /disabled/);
  assert.deepEqual(f.requests, ['EventStream']);
});

import { schedule } from './schedule.mjs';
import { Observers } from './observe.mjs';
import { installLinuxComputerUse } from './native-client.mjs';
import { validateNativeRequest } from './native-protocol.mjs';

test('ordered window lanes isolate failures and run different windows in parallel', async () => {
  const log = [];
  let release;
  const hold = new Promise((r) => {
    release = r;
  });
  const failed = schedule('first', async () => {
    log.push(1);
    await hold;
    throw Error('expected');
  });
  const next = schedule('first', () => log.push(3));
  await schedule('second', () => log.push(2));
  assert.deepEqual(log, [1, 2]);
  release();
  await assert.rejects(failed, /expected/);
  await next;
  assert.deepEqual(log, [1, 2, 3]);
});
test('scheduler caps concurrency even across many independent windows', async () => {
  let n = 0,
    high = 0;
  await Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      schedule(String(i), async () => {
        high = Math.max(high, ++n);
        await sleep(5);
        n--;
      }),
    ),
  );
  assert.equal(high, 4);
});
test('a stale queued binding never sends input after a close', async (t) => {
  const f = await fixture(t);
  const b = f.session.bind(editor);
  let release;
  const held = schedule(
    f.session.socket + ':9',
    () =>
      new Promise((r) => {
        release = r;
      }),
  );
  const input = f.input(b);
  await until(() => !!release);
  f.emit({ WindowClosed: { id: 9 } });
  await until(() => !f.session.bindings.has('9'));
  release();
  await held;
  await assert.rejects(input, /Stale/);
  assert.ok(!f.requests.some((q) => q.AgentInput));
});
test('a new focus veto stops a chunked text operation before sending the next part', async (t) => {
  const f = await fixture(t);
  const b = f.session.bind(editor);
  const request = f.session.request.bind(f.session);
  f.session.request = async (message) => {
    const result = await request(message);
    if (message.AgentInput) f.windows = [{ ...editor, is_focused: true }];
    return result;
  };
  await assert.rejects(f.input(b, 'type_text', { text: 'a'.repeat(255) + '😀' + 'z'.repeat(300) }), /paused/);
  const sent = f.requests.filter((m) => m.AgentInput);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].AgentInput.events[0].Text.text, 'a'.repeat(255) + '😀');
});
test('typed fragments batch in order but never cross a key or window boundary', async (t) => {
  const calls = [];
  const saved = globalThis.nodeRepl;
  t.after(() => {
    globalThis.nodeRepl = saved;
  });
  globalThis.nodeRepl = {
    write: () => {},
    rpc: async (name, q) => {
      const id = Number(q.app.slice(13));
      if (q.method === 'get_app_state')
        return { binding: 'bound' + id, window_context: { window_id: id }, accessibility_tree: [] };
      calls.push([id, q.binding, q.params.text ?? q.params.key]);
    },
  };
  const cua = installLinuxComputerUse({});
  const a = await cua.getApp({ windowId: 11 }),
    b = await cua.getApp({ windowId: 12 });
  await Promise.all([a.typeText('a'), a.typeText('b'), a.pressKey('Tab'), b.typeText('X'), a.typeText('c')]);
  assert.deepEqual(
    calls.filter((c) => c[0] === 11),
    [
      [11, 'bound11', 'ab'],
      [11, 'bound11', 'Tab'],
      [11, 'bound11', 'c'],
    ],
  );
  assert.deepEqual(
    calls.filter((c) => c[0] === 12),
    [[12, 'bound12', 'X']],
  );
});
test('invalid crop parameters fail before IPC', () => {
  for (const region of [
    null,
    { x: 0, y: 0, width: -1, height: 4 },
    { x: 1.5, y: 0, width: 1, height: 4 },
    { x: 0, y: 0, width: 1, height: 4, path: 'x' },
  ]) {
    assert.throws(
      () => validateNativeRequest({ method: 'screenshot', app: 'test', params: { region } }),
      /region/,
    );
  }
});
test('a stopped observation pool rejects pending and future reads', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cua-stop-'));
  const cmd = join(root, 'worker');
  writeFileSync(cmd, `#!${process.execPath}\nprocess.stdin.resume();`, { mode: 0o700 });
  const pool = new Observers(cmd);
  t.after(() => {
    pool.close();
    rmSync(root, { recursive: true, force: true });
  });
  const pending = Array.from({ length: 6 }, () => pool.run({ kind: 'ax' }));
  pool.close();
  for (const task of pending) await assert.rejects(task, /cancelled/);
  await assert.rejects(pool.run({ kind: 'ax' }), /cancelled/);
});
