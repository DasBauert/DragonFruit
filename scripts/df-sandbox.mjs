// Runs DragonFruit in a sandbox that a script or an agent can drive (Windows).
//
//   npm run sandbox:df -- start [--no-build] [--fresh] [file ...]
//   npm run sandbox:df -- import <file ...>
//   npm run sandbox:df -- mark
//   npm run sandbox:df -- wait <regex> [seconds]
//   npm run sandbox:df -- log [regex] [--all]
//   npm run sandbox:df -- clicktext <text> [index]
//   npm run sandbox:df -- fill <label> <value>
//   npm run sandbox:df -- islands <scene.voxl | print.nanodlp> [--printer bundle.json] [--threshold 128]
//   npm run sandbox:df -- stop
//
// The sandbox is a build under its own app identifier, so its settings,
// autosaves, logs and single-instance lock are its own and it can run beside the
// user's DragonFruit. Its CDP port is the one `npm run profile:df` drives.
// See docs/dev/app-sandbox.md.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { unzipSync, unzlibSync } from 'fflate';

const ROOT = resolve(import.meta.dirname, '..');
const SANDBOX = join(tmpdir(), 'df-sandbox');
const STATE = join(SANDBOX, 'state.json');
const LOG = join(SANDBOX, 'app.log');
const APP_ID = 'org.openresinalliance.dragonfruit.sandbox';
const APP_DIRS = [join(process.env.APPDATA ?? '', APP_ID), join(process.env.LOCALAPPDATA ?? '', APP_ID)];
const AUTOSAVE = join(APP_DIRS[0], 'autosave', 'scene_autosave.voxl');
const TARGET_DIR = join(ROOT, 'src-tauri', 'target', 'sandbox');
const EXE = join(TARGET_DIR, 'debug', 'dragonfruit-desktop.exe');
const DEV_URL = 'http://localhost:3005';
const CDP_PORT = 9222;
// Repeats every few milliseconds once the webview is gone; it says nothing.
const LOG_NOISE = /HRESULT\(0x8007139F\)/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const readState = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf-8')) : null);
const writeState = (state) => writeFileSync(STATE, JSON.stringify(state, null, 1));

function runningDragonFruitPids() {
  const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf-8' });
  return out.split(/\r?\n/)
    .map((line) => line.split('","'))
    .filter((cols) => /dragonfruit/i.test(cols[0] ?? ''))
    .map((cols) => Number(cols[1]));
}

const isAlive = (pid) => Boolean(pid) && runningDragonFruitPids().includes(pid);
const killTree = (pid) => spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });

async function reachable(url) {
  try {
    await fetch(url);
    return true;
  } catch {
    return false;
  }
}

async function cdpPage() {
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
  return targets.find((t) => t.type === 'page' && t.url.includes('localhost:3005') && !t.url.includes('splashscreen'));
}

async function cdpSession() {
  const page = await cdpPage();
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = nextId++;
    pending.set(id, (msg) => (msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluateIn = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    const details = result.exceptionDetails;
    if (details) throw new Error(details.exception?.description ?? JSON.stringify(details));
    return result.result.value;
  };
  return { send, evaluate: evaluateIn, close: () => ws.close() };
}

async function evaluate(expression) {
  const session = await cdpSession();
  try {
    return await session.evaluate(expression);
  } finally {
    session.close();
  }
}

const logText = () => (existsSync(LOG) ? readFileSync(LOG, 'utf-8') : '');
const logLinesFrom = (offset) => logText().slice(offset).split(/\r?\n/).filter((l) => l && !LOG_NOISE.test(l));
const shorten = (line) => line.replace(/^\[[^\]]*\]\[[^\]]*\]/, '').replace(/\[webview:[^\]]*\]/, '[webview]');

function requireRunning() {
  const state = readState();
  if (!state || !isAlive(state.appPid)) fail('The sandbox is not running. Start it with: npm run sandbox:df -- start');
  return state;
}

async function waitFor(check, seconds, what) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`timed out after ${seconds}s waiting for ${what}`);
}

async function start(args) {
  const files = args.filter((a) => !a.startsWith('--'));
  const state = readState();
  if (state && isAlive(state.appPid)) fail(`The sandbox is already running (pid ${state.appPid}).`);

  if (!args.includes('--no-build')) {
    // The feature set `tauri dev` builds, so the app loads the dev server. The
    // identifier is compiled in, hence the separate target directory.
    const build = spawnSync('cargo', ['build', '--manifest-path', join(ROOT, 'src-tauri', 'Cargo.toml'), '--no-default-features', '--features', 'tauri-wry'], {
      stdio: ['ignore', 2, 2],
      env: { ...process.env, CARGO_TARGET_DIR: TARGET_DIR, TAURI_CONFIG: JSON.stringify({ identifier: APP_ID }) },
    });
    if (build.status !== 0) fail('cargo build failed (cargo, CMake and Ninja must be on PATH).');
  }
  if (!existsSync(EXE)) fail(`${EXE} is missing; run without --no-build.`);

  // --fresh starts from a first run: no settings, no printer, no autosave.
  if (args.includes('--fresh')) for (const dir of APP_DIRS) rmSync(dir, { recursive: true, force: true });
  rmSync(AUTOSAVE, { force: true });
  mkdirSync(SANDBOX, { recursive: true });

  let devPid = null;
  if (!(await reachable(DEV_URL))) {
    const devLog = openSync(join(SANDBOX, 'next-dev.log'), 'w');
    const dev = spawn('npm run dev', { cwd: ROOT, shell: true, detached: true, windowsHide: true, stdio: ['ignore', devLog, devLog] });
    dev.unref();
    closeSync(devLog);
    devPid = dev.pid;
    console.log(`dev server starting (pid ${devPid}), log ${join(SANDBOX, 'next-dev.log')}`);
    await waitFor(() => reachable(DEV_URL), 300, 'the dev server');
  }

  const log = openSync(LOG, 'w');
  const app = spawn(EXE, [], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}` },
  });
  app.unref();
  closeSync(log);
  writeState({ appPid: app.pid, devPid, mark: 0 });
  console.log(`app started (pid ${app.pid}), log ${LOG}, autosave ${AUTOSAVE}`);

  await waitFor(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('canvas'))"), 180, 'the scene canvas');
  console.log('ready');
  if (files.length > 0) await importFiles(files);
}

async function importFiles(files) {
  requireRunning();
  const paths = files.map((f) => resolve(f));
  for (const p of paths) if (!existsSync(p)) fail(`not found: ${p}`);
  const count = () => (logText().match(/\[processGeometry\] planes/g) ?? []).length;
  const before = count();
  const offset = logText().length;
  // The payload of a native drop: the import takes the path-backed route.
  await evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
    event: 'tauri://drag-drop',
    payload: { paths: ${JSON.stringify(paths)}, position: { x: innerWidth / 2, y: innerHeight / 2 } },
  })`);
  try {
    await waitFor(async () => count() >= before + paths.length, 900, `${paths.length} model(s) to load`);
  } finally {
    for (const line of logLinesFrom(offset).filter((l) => /load_mesh|processGeometry|error|panic/i.test(l))) console.log(shorten(line));
  }
  console.log(`imported ${paths.length} file(s)`);
}

function mark() {
  const state = requireRunning();
  writeState({ ...state, mark: logText().length });
  console.log('log marked');
}

async function wait(args) {
  const state = requireRunning();
  const pattern = new RegExp(args[0]);
  const seconds = Number(args[1] ?? 120);
  const line = await waitFor(async () => logLinesFrom(state.mark ?? 0).find((l) => pattern.test(l)), seconds, `/${args[0]}/ in the log`);
  console.log(shorten(line));
}

function log(args) {
  const state = readState();
  const pattern = args[0] && !args[0].startsWith('--') ? new RegExp(args[0]) : null;
  const lines = logLinesFrom(args.includes('--all') ? 0 : state?.mark ?? 0);
  for (const line of lines) if (!pattern || pattern.test(line)) console.log(shorten(line));
}

/**
 * Type a value into the input that belongs to a visible label: the first input
 * in the closest ancestor of the label that has one. Trusted input end to end,
 * so the field's own commit (Enter) runs.
 */
async function fillField(args) {
  requireRunning();
  const [label, value] = args;
  if (!label || value === undefined) fail('Usage: npm run sandbox:df -- fill <label> <value>');
  const session = await cdpSession();
  try {
    const box = await session.evaluate(`(() => {
      const want = ${JSON.stringify(label.toLowerCase())};
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const labels = [...document.querySelectorAll('body *')]
        .filter((el) => visible(el) && (el.innerText ?? '').trim().toLowerCase() === want && el.children.length === 0);
      for (const found of labels) {
        for (let up = found.parentElement; up; up = up.parentElement) {
          const input = [...up.querySelectorAll('input:not([type=checkbox]):not([type=radio]), textarea')].find(visible);
          if (!input) continue;
          input.scrollIntoView({ block: 'center' });
          const r = input.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }
      return null;
    })()`);
    if (!box) fail(`no input next to a label "${label}"`);
    const at = { x: box.x, y: box.y, pointerType: 'mouse' };
    await session.send('Input.dispatchMouseEvent', { ...at, type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1 });
    await session.send('Input.dispatchMouseEvent', { ...at, type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1 });
    await session.evaluate('document.activeElement?.select?.()');
    await session.send('Input.insertText', { text: String(value) });
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
    const now = await session.evaluate('document.activeElement?.value ?? null');
    console.log(`filled "${label}" with ${value}${now === null ? '' : ` (field now ${now})`}`);
  } finally {
    session.close();
  }
}

// The innermost visible element whose text, aria-label or title is `text` (or,
// failing that, contains it), clicked through trusted input as a pointer would.
async function clickText(args) {
  requireRunning();
  const text = args[0];
  const index = Number(args[1] ?? 0);
  if (!text) fail('Usage: npm run sandbox:df -- clicktext <text> [index]');
  const session = await cdpSession();
  try {
    const box = await session.evaluate(`(() => {
      const want = ${JSON.stringify(text.toLowerCase())};
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      // Icon buttons carry their name in aria-label or title instead of text.
      const names = (el) => [el.innerText ?? '', el.getAttribute('aria-label') ?? '', el.getAttribute('title') ?? '']
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean);
      const has = (el, match) => names(el).some(match);
      const all = [...document.querySelectorAll('body *')].filter(visible);
      const pick = (match) => all.filter((el) => has(el, match) && ![...el.children].some((c) => visible(c) && has(c, match)));
      const hits = pick((t) => t === want).concat(pick((t) => t !== want && t.includes(want)));
      const el = hits[${index}];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName, count: hits.length };
    })()`);
    if (!box) fail(`no visible element with text "${text}"`);
    const at = { x: box.x, y: box.y, pointerType: 'mouse' };
    await session.send('Input.dispatchMouseEvent', { ...at, type: 'mouseMoved', buttons: 0 });
    await session.send('Input.dispatchMouseEvent', { ...at, type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1 });
    await session.send('Input.dispatchMouseEvent', { ...at, type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1 });
    console.log(`clicked <${box.tag.toLowerCase()}> "${text}" (${box.count} match${box.count === 1 ? '' : 'es'})`);
  } finally {
    session.close();
  }
}

function stop() {
  const state = readState();
  if (!state) fail('No sandbox state; nothing to stop.');
  if (isAlive(state.appPid)) killTree(state.appPid);
  if (state.devPid) killTree(state.devPid);
  writeState({ ...state, appPid: null, devPid: null });
  console.log('stopped');
}

// --- islands ---------------------------------------------------------------

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let depth = 8;
  let colorType = 0;
  const idat = [];
  for (let at = 8; at < bytes.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      depth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    at += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels || (depth !== 8 && channels !== 1)) throw new Error(`unsupported PNG (color type ${colorType}, depth ${depth})`);
  const joined = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  idat.reduce((offset, d) => (joined.set(d, offset), offset + d.length), 0);
  const raw = unzlibSync(joined);
  const stride = Math.ceil((width * channels * depth) / 8);
  const bpp = Math.max(1, (channels * depth) / 8);
  const rows = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = rows.subarray(y * stride, (y + 1) * stride);
    const up = y > 0 ? rows.subarray((y - 1) * stride, y * stride) : new Uint8Array(stride);
    // One loop per filter type: a print layer is tens of millions of bytes.
    if (filter === 0) {
      row.set(src);
    } else if (filter === 1) {
      for (let x = 0; x < stride; x += 1) row[x] = src[x] + (x >= bpp ? row[x - bpp] : 0);
    } else if (filter === 2) {
      for (let x = 0; x < stride; x += 1) row[x] = src[x] + up[x];
    } else if (filter === 3) {
      for (let x = 0; x < stride; x += 1) row[x] = src[x] + (((x >= bpp ? row[x - bpp] : 0) + up[x]) >> 1);
    } else {
      for (let x = 0; x < stride; x += 1) {
        const a = x >= bpp ? row[x - bpp] : 0;
        const b = up[x];
        const c = x >= bpp ? up[x - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        row[x] = src[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
    }
  }
  if (depth === 8 && channels === 1) return { width, height, gray: rows };
  // One byte per pixel: the first channel, scaled to 0-255.
  const gray = new Uint8Array(width * height);
  const max = (1 << depth) - 1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (depth === 8) {
        gray[y * width + x] = rows[y * stride + x * channels];
      } else {
        const bit = x * depth;
        const v = (rows[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
        gray[y * width + x] = Math.round((v * 255) / max);
      }
    }
  }
  return { width, height, gray };
}

// Solid pixels are grouped into 4-connected regions through runs. A region
// none of whose pixels is solid in the layer below starts in mid-air.
function findIslands(layer, below, threshold) {
  const { width, height, gray } = layer;
  const parent = [];
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const runs = [];
  let previousRow = [];
  for (let y = 0; y < height; y += 1) {
    const row = [];
    for (let x = 0; x < width;) {
      if (gray[y * width + x] < threshold) {
        x += 1;
        continue;
      }
      const x0 = x;
      while (x < width && gray[y * width + x] >= threshold) x += 1;
      const run = { y, x0, x1: x - 1, id: runs.length };
      parent.push(run.id);
      for (const above of previousRow) {
        if (above.x1 >= run.x0 && above.x0 <= run.x1) parent[find(above.id)] = find(run.id);
      }
      runs.push(run);
      row.push(run);
    }
    previousRow = row;
  }
  const regions = new Map();
  for (const run of runs) {
    const root = find(run.id);
    const region = regions.get(root) ?? { area: 0, sx: 0, sy: 0, supported: false };
    const length = run.x1 - run.x0 + 1;
    region.area += length;
    region.sx += ((run.x0 + run.x1) / 2) * length;
    region.sy += run.y * length;
    if (below && !region.supported) {
      for (let x = run.x0; x <= run.x1; x += 1) {
        if (below.gray[run.y * width + x] >= threshold) {
          region.supported = true;
          break;
        }
      }
    }
    regions.set(root, region);
  }
  return [...regions.values()].filter((r) => below && !r.supported);
}

const DEFAULT_PRINTER = join(ROOT, 'scripts', 'bench', 'printers', 'saturn_2-bundle.json');

/** Every `outputFormat` in a printer bundle, set to `format`. */
function withOutputFormat(node, format) {
  if (Array.isArray(node)) return node.map((item) => withOutputFormat(item, format));
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [
    key,
    key === 'outputFormat' ? format : withOutputFormat(value, format),
  ]));
}

/**
 * Slice a scene to NanoDLP, whose layers are PNGs in a ZIP: the one kind of
 * print file the layer reader opens. CTB and GOO are not.
 */
function sliceForIslands(scene, printer) {
  const bundle = join(SANDBOX, 'islands-printer.json');
  const out = join(SANDBOX, 'islands.nanodlp');
  writeFileSync(bundle, JSON.stringify(withOutputFormat(JSON.parse(readFileSync(printer, 'utf8')), '.nanodlp')));
  rmSync(out, { force: true });
  console.log(`slicing ${scene} with ${printer}`);
  const run = spawnSync(
    `npx tsx scripts/dragonfruit-ts-cli.ts scene slice "${resolve(scene)}" -o "${out}" --printer "${bundle}"`,
    { cwd: ROOT, shell: true, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  if (run.status !== 0 || !existsSync(out)) fail('scene slice failed');
  return out;
}

function islands(args) {
  const usage = 'Usage: npm run sandbox:df -- islands <scene.voxl | print.nanodlp> [--printer bundle.json] [--threshold 128]';
  const option = (name) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const input = args[0];
  if (!input || input.startsWith('--') || !existsSync(input)) fail(usage);
  const threshold = Number(option('--threshold') ?? 128);
  mkdirSync(SANDBOX, { recursive: true });
  const file = input.toLowerCase().endsWith('.voxl') ? sliceForIslands(input, option('--printer') ?? DEFAULT_PRINTER) : input;
  let entries;
  try {
    entries = unzipSync(readFileSync(file), { filter: (entry) => /^\d+\.png$/.test(entry.name) });
  } catch {
    entries = {};
  }
  const layers = Object.keys(entries).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  // No layer read: the file is not a ZIP of PNG layers (CTB and GOO are not).
  if (layers.length === 0) fail(`no layers read from ${file}; pass the scene (.voxl) or a .nanodlp file`);
  let below = null;
  let total = 0;
  for (const name of layers) {
    const layer = decodePng(entries[name]);
    delete entries[name];
    for (const island of findIslands(layer, below, threshold)) {
      total += 1;
      console.log(`layer ${parseInt(name, 10)}: island of ${island.area} px at (${Math.round(island.sx / island.area)}, ${Math.round(island.sy / island.area)}) px`);
    }
    below = layer;
  }
  console.log(`${layers.length} layers, ${total} island(s)`);
}

// --- dispatch ----------------------------------------------------------------

if (process.platform !== 'win32') fail('The sandbox drives WebView2 over CDP, which only Windows has.');
const [, , command, ...rest] = process.argv;
const commands = {
  start: () => start(rest),
  import: () => importFiles(rest),
  mark,
  wait: () => wait(rest),
  log: () => log(rest),
  clicktext: () => clickText(rest),
  fill: () => fillField(rest),
  islands: () => islands(rest),
  stop,
};
if (!commands[command]) fail(`Commands: ${Object.keys(commands).join(', ')}`);
try {
  await commands[command]();
} catch (error) {
  // A timeout or a lost connection is an answer, not a crash.
  fail(error instanceof Error ? error.message : String(error));
}
