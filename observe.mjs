// Workers never receive input events. Drop a hung worker, not its whole desktop session.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class Observers {
  workers = new Set();
  waiting = [];
  constructor(command = '@observer@') {
    this.command = command;
  }
  async run(job) {
    if (this.closed) throw Error('Observation cancelled');
    let worker = [...this.workers].find((w) => !w.current);
    if (!worker) {
      if (this.workers.size >= 4)
        return new Promise((resolve, reject) => {
          this.waiting.push({ job, resolve, reject });
        });
      const child = spawn(this.command, [], { stdio: ['pipe', 'pipe', 'ignore'] });
      worker = { child };
      this.workers.add(worker);
      const fail = (err) => this.drop(worker, err);
      child.on('error', fail);
      child.on('exit', () => fail(Error('Observation worker exited')));
      child.stdin.on('error', fail);
      const lines = createInterface({ input: child.stdout });
      lines.on('error', fail);
      lines.on('line', (line) => {
        const pending = worker.current;
        if (!pending) return;
        try {
          const reply = JSON.parse(line);
          clearTimeout(worker.timer);
          worker.current = null;
          worker.timer = setTimeout(() => this.drop(worker), 15000).unref();
          if (reply.error) pending.reject(Error(reply.error));
          else pending.resolve(reply.result);
          this.next();
        } catch (err) {
          fail(err);
        }
      });
    }
    clearTimeout(worker.timer);
    return new Promise((resolve, reject) => {
      worker.current = { resolve, reject };
      worker.timer = setTimeout(
        () => this.drop(worker, Error('Read-only observation timed out')),
        job.kind === 'image' ? 5000 : 2300,
      );
      worker.child.stdin.write(JSON.stringify(job) + '\n');
    });
  }
  next() {
    const request = this.waiting.shift();
    if (request) this.run(request.job).then(request.resolve, request.reject);
  }
  drop(worker, error) {
    if (!this.workers.delete(worker)) return;
    clearTimeout(worker.timer);
    worker.current?.reject(error ?? Error('Observation cancelled'));
    worker.current = null;
    worker.child.kill('SIGKILL');
    if (!this.closed) this.next();
  }
  close() {
    this.closed = true;
    for (const waiter of this.waiting.splice(0)) waiter.reject(Error('Observation cancelled'));
    for (const w of this.workers) this.drop(w);
  }
}

export async function readState(session, workers, b, params) {
  const w = await session.check(b);
  const others = [...session.windows.values()].filter((x) => x.pid === w.pid && String(x.id) !== b.id);
  const job = {
    kind: 'ax',
    detailed: params.detailed === true,
    pid: w.pid,
    title: w.title,
    siblings: !!others.length,
    duplicate: others.some((x) => x.title === w.title),
    max_nodes: params.max_nodes ?? 1000,
    max_depth: params.max_depth ?? 32,
  };
  const result = await workers
    .run(job)
    .catch((e) => ({ accessibility_tree: [], accessibility_error: e.message }));
  const now = await session.check(b);
  const peers = [...session.windows.values()].filter((x) => x.pid === w.pid && String(x.id) !== b.id);
  if (others.length !== peers.length || (w.title !== now.title && peers.length))
    throw Error('Target title changed during accessibility read');
  const [width, height] = now.layout?.window_size ?? [];
  const bounds = { width, height };
  const xy = now.layout?.tile_pos_in_workspace_view;
  const offset = now.layout?.window_offset_in_tile;
  if (xy && offset) {
    const [{ Workspaces }, { Outputs }] = await Promise.all([
      session.request('Workspaces'),
      session.request('Outputs'),
    ]);
    const output = Workspaces.find((ws) => ws.id === now.workspace_id)?.output;
    const origin = Outputs[output]?.logical;
    if (origin) {
      bounds.x = Math.round(xy[0] + offset[0] + origin.x);
      bounds.y = Math.round(xy[1] + offset[1] + origin.y);
    }
  }
  return {
    ...result,
    binding: b.key,
    window_context: {
      app_id: now.app_id,
      pid: now.pid,
      window_id: now.id,
      title: now.title,
      backend: 'niri',
      bounds,
      focused: now.is_focused,
      workspace: now.workspace_id,
      hidden: false,
    },
  };
}
