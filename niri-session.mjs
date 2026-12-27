// Event stream for discovery. Mutations always check a fresh compositor snapshot.
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

function parse(line) {
  return JSON.parse(line, (_, value, ctx) =>
    typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) ? ctx.source : value,
  );
}

export function windowId(value) {
  const id = String(value);
  if (!/^[1-9]\d{0,19}$/.test(id) || BigInt(id) > 18446744073709551615n)
    throw Error('Invalid Niri window ID');
  return JSON.rawJSON(id);
}

function processStart(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error('Window has no verifiable PID');
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat
    .slice(stat.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/);
  if (fields[0] === 'Z' || !fields[19]) throw Error('Window process exited');
  return fields[19];
}

export function launchedBy(pid, token) {
  try {
    if (!Number.isSafeInteger(pid) || pid < 1) return false;
    const env = readFileSync(`/proc/${pid}/environ`);
    return (
      env.includes(Buffer.from('NIRI_AGENT_LAUNCH=1\0')) &&
      env.includes(Buffer.from(`CUA_LAUNCH_ID=${token}\0`))
    );
  } catch {
    return false;
  }
}

export function describe(w) {
  return {
    id: 'linux-window:' + w.id,
    displayName: w.app_id || w.title || 'Linux app',
    title: w.title ?? undefined,
    isRunning: true,
    focused: w.is_focused,
  };
}

function unique(matches) {
  if (matches.length > 1) throw Error('Multiple matching windows; select an explicit window ID');
  return matches[0];
}

export class NiriSession {
  windows = new Map();
  bindings = new Map();
  waiters = new Set();
  sockets = new Set();
  enabled = true;
  constructor(socket, { startTime = processStart, owns = launchedBy } = {}) {
    this.socket = socket;
    this.startTime = startTime;
    this.owns = owns;
  }

  // A separate request socket prevents a stalled screenshot from blocking the event stream.
  request(message) {
    if (!this.enabled) throw Error('Niri service closed');
    return new Promise((resolve, reject) => {
      const stream = this.stream;
      const socket = createConnection(this.socket);
      this.sockets.add(socket);
      const timer = setTimeout(() => socket.destroy(Error('Niri IPC timeout; no replay')), 10000);
      socket.once('error', reject);
      socket.once('close', () => {
        clearTimeout(timer);
        this.sockets.delete(socket);
        reject(Error('Niri connection closed; no replay'));
      });
      socket.once('connect', () => {
        if (!this.enabled || !stream || stream.destroyed || this.stream !== stream)
          return socket.destroy(Error('Niri stream changed; command cancelled'));
        socket.write(JSON.stringify(message) + '\n');
      });
      const reader = createInterface({ input: socket });
      reader.on('error', reject);
      reader.once('line', (line) => {
        socket.destroy();
        try {
          const reply = parse(line);
          if (!Object.hasOwn(reply, 'Ok')) throw Error(reply.Err || 'Bad Niri reply');
          resolve(reply.Ok);
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  ready() {
    if (!this.enabled) throw Error('Niri service closed');
    if (this.connection) return this.connection;
    this.connection = new Promise((resolve, reject) => {
      const stream = (this.stream = createConnection(this.socket));
      const timer = setTimeout(() => stream.destroy(Error('No Niri snapshot')), 3000);
      let synced = false;
      const fail = (error) => {
        if (stream !== this.stream) return;
        clearTimeout(timer);
        this.stream = this.connection = undefined;
        stream.destroy();
        for (const socket of this.sockets) socket.destroy();
        this.windows.clear();
        this.bindings.clear();
        for (const fn of this.waiters) fn(error);
        reject(error);
      };
      stream.once('error', fail);
      stream.once('close', () => fail(Error('Niri stream disconnected; bind again')));
      stream.once('connect', () => stream.write('"EventStream"\n'));
      const reader = createInterface({ input: stream });
      reader.on('error', fail);
      reader.on('line', (line) => {
        if (stream !== this.stream) return;
        try {
          const e = parse(line);
          if (e.Err) throw Error(e.Err);
          if (e.WindowsChanged) {
            this.windows.clear();
            this.bindings.clear();
            for (const w of e.WindowsChanged.windows) this.windows.set(String(w.id), w);
            synced = true;
            clearTimeout(timer);
            resolve();
          } else if (!synced) return;
          else if (e.WindowOpenedOrChanged) {
            const w = e.WindowOpenedOrChanged.window;
            const id = String(w.id);
            const old = this.windows.get(id);
            if (old && (old.pid !== w.pid || old.app_id !== w.app_id)) this.bindings.delete(id);
            this.windows.set(id, w);
            if (w.is_focused) this.focus(id);
          } else if (e.WindowFocusChanged) this.focus(String(e.WindowFocusChanged.id));
          else if (e.WindowClosed) {
            const id = String(e.WindowClosed.id);
            this.windows.delete(id);
            this.bindings.delete(id);
          } else if (e.WindowLayoutsChanged) {
            for (const [id, layout] of e.WindowLayoutsChanged.changes) {
              const w = this.windows.get(String(id));
              if (w) w.layout = layout;
            }
          } else return;
          for (const fn of this.waiters) fn();
        } catch (err) {
          fail(err);
        }
      });
    });
    return this.connection;
  }

  focus(id) {
    for (const [key, w] of this.windows) w.is_focused = key === id;
  }

  close() {
    this.enabled = false;
    this.stream?.destroy();
    for (const s of this.sockets) s.destroy();
    this.windows.clear();
    this.bindings.clear();
    for (const fn of this.waiters) fn(Error('Niri service closed'));
  }

  match(ids, filter = () => true) {
    return unique([...this.windows.values()].filter((w) => ids.has(w.app_id?.toLowerCase()) && filter(w)));
  }

  resolve(app) {
    if (!app) throw Error('A window target is required');
    const w = app.startsWith('linux-window:')
      ? this.windows.get(app.slice('linux-window:'.length))
      : this.match(new Set([app.toLowerCase()]));
    if (!w) throw Error('No window matched ' + app);
    return w;
  }

  bind(w) {
    const id = String(w.id);
    const start = this.startTime(w.pid);
    const old = this.bindings.get(id);
    if (old && old.start === start && old.pid === w.pid && old.app === w.app_id) return old;
    const b = { id, pid: w.pid, start, app: w.app_id, key: randomUUID() };
    this.bindings.set(id, b);
    return b;
  }

  async check(b, input = false) {
    const { Windows: all } = await this.request('Windows');
    const w = all.find((w) => String(w.id) === b.id);
    if (
      !this.enabled ||
      this.stream?.destroyed ||
      this.bindings.get(b.id) !== b ||
      !w ||
      w.pid !== b.pid ||
      w.app_id !== b.app ||
      this.startTime(w.pid) !== b.start
    ) {
      throw Error('Window identity changed; bind again');
    }
    if (input) {
      const focused = all.find((w) => w.is_focused);
      if (!focused || !focused.pid || focused.pid === w.pid || w.is_focused)
        throw Error('Input paused: user focus is shared with the target or unknown');
    }
    return w;
  }

  async requireAgent() {
    if (process.env.CODEX_COMPUTER_USE_NIRI_AGENT === '0') throw Error('Background mode disabled');
    try {
      await this.request({ AgentInput: { window_id: 0, events: [] } });
    } catch (e) {
      if (e.message === 'no window with id 0') return;
      throw Error('Niri AgentInput unavailable: ' + e.message);
    }
    throw Error('Unrecognized Niri AgentInput probe');
  }

  async launch(ids, start) {
    const existing = this.match(ids);
    if (existing) return existing;
    const before = new Set(this.windows.keys());
    const token = randomUUID();
    const connection = this.connection;
    await this.requireAgent();
    if (!this.enabled || this.connection !== connection) throw Error('Niri session changed');
    const appeared = this.match(ids);
    if (appeared) return appeared;
    await start(token);
    // Check the cache before waiting: mapping can precede gio's exit.
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => inspect(Error('No verified new window; not retrying launch')), 9000);
      const inspect = (error) => {
        try {
          if (error) throw error;
          if (!this.enabled || this.connection !== connection) throw Error('Niri session changed');
          const w = this.match(ids, (w) => !before.has(String(w.id)) && this.owns(w.pid, token));
          if (!w) return;
          resolve(w);
        } catch (e) {
          reject(e);
        }
        clearTimeout(timer);
        this.waiters.delete(inspect);
      };
      this.waiters.add(inspect);
      inspect();
    });
  }
}
