import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { windowId } from './niri-session.mjs';

const modifiers = new Map(
  Object.entries({
    ctrl: 29,
    control: 29,
    alt: 56,
    option: 56,
    shift: 42,
    meta: 125,
    super: 125,
    cmd: 125,
    command: 125,
  }),
);
const keys = new Map(
  Object.entries({
    enter: 28,
    return: 28,
    escape: 1,
    esc: 1,
    tab: 15,
    backspace: 14,
    delete: 111,
    del: 111,
    space: 57,
    home: 102,
    end: 107,
    pageup: 104,
    pagedown: 109,
    arrowleft: 105,
    left: 105,
    arrowright: 106,
    right: 106,
    arrowup: 103,
    up: 103,
    arrowdown: 108,
    down: 108,
  }),
);
for (const [row, start] of [
  ['1234567890', 2],
  ['qwertyuiop', 16],
  ['asdfghjkl', 30],
  ['zxcvbnm', 44],
])
  [...row].forEach((ch, i) => keys.set(ch, start + i));
for (let i = 1; i <= 12; i++) keys.set('f' + i, i <= 10 ? 58 + i : 76 + i);

function chord(key) {
  const parts = key.toLowerCase().replace(/[ _-]/g, '').split('+');
  const last = parts.pop();
  const codes = parts.map((p) => modifiers.get(p));
  codes.push(keys.get(last) ?? (!parts.length ? modifiers.get(last) : undefined));
  if (codes.includes(undefined) || new Set(codes).size !== codes.length) throw Error('Unsupported key chord');
  const events = codes.map((keycode) => ({ Key: { keycode, pressed: true } }));
  return events.concat(codes.reverse().map((keycode) => ({ Key: { keycode, pressed: false } })));
}

async function encode(path, g, p, workers) {
  const { region } = p;
  if (region && (region.x + region.width > g.width || region.y + region.height > g.height))
    throw Error('Region outside the target screenshot');
  const width = region?.width ?? g.width,
    height = region?.height ?? g.height;
  const format = p.format ?? 'png',
    max = p.max_bytes ?? 2097152;
  const scale = Math.min(p.scale ?? 1, (p.max_width ?? 1920) / width, (p.max_height ?? 1920) / height);
  const original = (await stat(path)).size;
  let output = path,
    size = { width, height };
  if (region || format !== 'png' || scale < 1 || original > max) {
    output = path + '.out';
    size = await workers.run({
      kind: 'image',
      path,
      output,
      width: g.width,
      height: g.height,
      region,
      scale,
      format,
      quality: p.quality ?? 80,
      max_bytes: max,
    });
  }
  const bytes = await readFile(output);
  if (bytes.length > max || !bytes.length) throw Error('Invalid screenshot size');
  return {
    ...size,
    coordinate_width: g.width,
    coordinate_height: g.height,
    scale: size.width / width,
    resized: size.width !== width || size.height !== height,
    region,
    cropped_to_window: true,
    source: 'niri-agent',
    bytes: bytes.length,
    original_bytes: original,
    max_bytes: max,
    format,
    mime_type: 'image/' + format,
    data_url: 'data:image/' + format + ';base64,' + bytes.toString('base64'),
  };
}

function size(w) {
  return JSON.stringify([w.workspace_id, w.layout?.window_size]);
}

async function capture(session, b, options, workers, retryResize = true) {
  b.geometry = undefined;
  const dir = await mkdtemp(join(process.env.XDG_RUNTIME_DIR || tmpdir(), 'cua-agent-'));
  try {
    const path = join(dir, 'window.png');
    const w = await session.check(b);
    const { AgentScreenshot: g } = await session.request({
      AgentScreenshot: {
        window_id: windowId(b.id),
        path,
        show_pointer: false,
      },
    });
    if (!(g?.scale > 0 && g.width > 0 && g.height > 0)) throw Error('Invalid Niri screenshot geometry');
    const result = options && (await encode(path, g, options, workers));
    if (size(await session.check(b)) !== size(w)) {
      // A newly mapped window can still be negotiating its initial size. Only a passive capture may repeat.
      if (retryResize) return capture(session, b, options, workers, false);
      throw Error('Window resized; capture again');
    }
    b.geometry = { ...g, size: size(w) };
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function pointer(method, g, p) {
  if (p.relative !== true) throw Error('Only window-relative coordinates are supported');
  function point(x, y) {
    if (![x, y].every(Number.isSafeInteger) || x < 0 || y < 0 || x >= g.width || y >= g.height)
      throw Error('Point outside the target screenshot');
    return { x: (x - g.geometry_x) / g.scale, y: (y - g.geometry_y) / g.scale };
  }
  const button = (button, pressed) => ({ Button: { button, pressed } });
  if (method === 'drag') {
    const a = point(p.start_x, p.start_y),
      z = point(p.end_x, p.end_y);
    const events = [{ Motion: a }, button(272, true)];
    for (let i = 1; i <= 20; i++)
      events.push({ Motion: { x: a.x + ((z.x - a.x) * i) / 20, y: a.y + ((z.y - a.y) * i) / 20 } });
    return [...events, button(272, false)];
  }
  const events = [{ Motion: point(p.x, p.y) }];
  if (method === 'click') {
    const buttons = new Map(
      Object.entries({
        left: 272,
        primary: 272,
        right: 273,
        secondary: 273,
        middle: 274,
        back: 278,
        forward: 277,
      }),
    );
    const code = buttons.get((p.button ?? 'left').toLowerCase()),
      count = p.click_count ?? 1;
    if (!code || !Number.isInteger(count) || count < 1 || count > 10) throw Error('Invalid click');
    for (let i = 0; i < count; i++) events.push(button(code, true), button(code, false));
  } else {
    const dir = p.direction.toLowerCase(),
      pages = p.pages ?? 1;
    if (!['up', 'down', 'left', 'right'].includes(dir) || !Number.isFinite(pages) || pages <= 0)
      throw Error('Invalid scroll');
    const step = Math.max(1, Math.round(pages * 5)) * 15;
    events.push({
      Axis: {
        vertical: dir === 'down' ? step : dir === 'up' ? -step : 0,
        horizontal: dir === 'right' ? step : dir === 'left' ? -step : 0,
      },
    });
  }
  return events;
}

export async function act(session, b, method, p, workers) {
  if (process.env.CODEX_COMPUTER_USE_NIRI_AGENT === '0') throw Error('Background mode disabled');
  if (method === 'screenshot') return { screenshot: await capture(session, b, p, workers) };
  const window_id = windowId(b.id);
  async function send(events, geometry) {
    const w = await session.check(b, true);
    if (geometry && geometry.size !== size(w)) throw Error('Window geometry changed; capture again');
    const reply = await session.request({ AgentInput: { window_id, events } });
    if (reply !== 'Handled') throw Error('Unexpected agent reply; no replay');
  }
  if (method === 'type_text') {
    if (typeof p.text !== 'string') throw Error('Text required');
    const browser =
      /^(microsoft-edge(-stable)?|google-chrome(-stable)?|chromium(-browser)?|brave-browser|vivaldi-stable)$/i.test(
        b.app,
      );
    const text = (value) => [{ Text: { text: value, unicode_input: browser ? 'CtrlShiftU' : 'Keymap' } }];
    if (/virt-manager|virt-viewer|remote-viewer/i.test(b.app)) {
      // Keep one event per remote character. Back off when IPC is slow.
      let interval = 100;
      for (const char of p.text) {
        const wait = (b.nextKeyAt ?? 0) - performance.now();
        if (wait > 0) await delay(Math.ceil(wait));
        const start = performance.now();
        await send(text(char));
        const elapsed = performance.now() - start;
        interval = elapsed > 12 ? 100 : Math.max(50, interval - 5);
        b.nextKeyAt = performance.now() + interval;
      }
    } else {
      // Bound time spent processing a single compositor event. Recheck focus between chunks.
      let chunk = '';
      for (const char of p.text) {
        chunk += char;
        if (chunk.length >= 256) {
          await send(text(chunk));
          chunk = '';
        }
      }
      if (chunk) await send(text(chunk));
    }
  } else if (method === 'press_key') await send(chord(p.key));
  else if (['click', 'drag', 'scroll'].includes(method)) {
    if (!b.geometry) {
      await session.check(b, true);
      await capture(session, b);
    }
    await send(pointer(method, b.geometry, p), b.geometry);
  } else if (method === 'toggle_maximize') {
    await session.check(b, true);
    await session.request({ Action: { MaximizeWindowToEdges: { id: window_id } } });
    b.geometry = undefined;
  } else throw Error('Unsupported background operation');
  return { ok: true, action: method, window_id: b.id, message: 'Delivered through Niri background IPC' };
}
