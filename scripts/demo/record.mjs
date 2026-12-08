#!/usr/bin/env node
// Records the README demo: a managed Quick run of `fixtures/probe-app` from the Dashboard to the
// finished report, then "Share report". Headless throughout: no window is ever shown.
//
// The renderer is the production build (`apps/desktop/dist`) in headless Chromium; a small
// stand-in for the desktop shell's IPC (`window.__TAURI_INTERNALS__`) forwards every
// `engine_call` to the real engine (`packages/cli/dist/main.js engine --stdio`) over JSON-RPC and
// its notifications back as `engine://event`. The folder picker answers with the demo folders.
// Frames come from the page's screencast and are written as an animated WebP that encodes only
// the changed rectangle of each frame.
//
// Regenerate (after `pnpm build`, with Playwright Chromium installed):
//   node scripts/demo/record.mjs [--out docs/images/demo/quick-run.webp]
// The work folder is `target/demo` (project copy, data directory, shared report); it is
// recreated on every run.

/* global window, OffscreenCanvas, createImageBitmap, ImageDecoder -- page functions run in Chromium */

import { spawn } from 'node:child_process';
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { animatedWebp } from './animated-webp.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const distDir = join(repoRoot, 'apps', 'desktop', 'dist');
const cliEntry = join(repoRoot, 'packages', 'cli', 'dist', 'main.js');
const workDir = join(repoRoot, 'target', 'demo');

const VIEWPORT = { width: 1280, height: 800 };
/** The recording's size: the viewport scaled down. */
const OUTPUT = { width: 1024, height: 640 };
/** At most this many frames per second are kept. */
const MAX_FPS = 10;
const QUALITY = 0.82;
/** The last frame stays this long before the loop restarts. */
const FINAL_HOLD_MS = 3500;
const MAX_BYTES = 4 * 1024 * 1024;

function log(message) {
  process.stderr.write(`[demo] ${message}\n`);
}

function parseArgs() {
  const args = process.argv.slice(2);
  let out = join(repoRoot, 'docs', 'images', 'demo', 'quick-run.webp');
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--out' && args[index + 1] !== undefined) {
      out = resolve(args[index + 1]);
      index += 1;
    } else {
      throw new Error('usage: record.mjs [--out <file.webp>]');
    }
  }
  return { out };
}

/** Playwright's browser cache: `PLAYWRIGHT_BROWSERS_PATH`, else its per-platform default. */
function playwrightCache() {
  const override = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (override) return override;
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  }
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** Serves the renderer build on a loopback port. */
function serveRenderer() {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    if (path === '/__blank') {
      // A blank page on this secure (loopback) origin, where ImageDecoder is available.
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>verify</title>');
      return;
    }
    let file = normalize(join(distDir, path));
    if (!file.startsWith(distDir + sep) || !existsSync(file) || statSync(file).isDirectory()) {
      file = join(distDir, 'index.html');
    }
    response.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(response);
  });
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolveServer({ origin: `http://127.0.0.1:${String(address.port)}`, server });
    });
  });
}

/** The engine over stdio, as the development shell starts it. */
function startEngine(dataDir) {
  const child = spawn(process.execPath, [cliEntry, 'engine', '--stdio', '--data-dir', dataDir], {
    cwd: repoRoot,
    // The browser comes from Playwright's cache: the app reports it as provided by the
    // environment, so the first-run screen does not open.
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: playwrightCache() },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-8192);
  });
  const pending = new Map();
  const listeners = new Set();
  let nextId = 1;
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method !== undefined) {
      for (const listener of listeners)
        listener({ method: message.method, params: message.params });
    }
  });
  return {
    call(method, params) {
      return new Promise((resolveCall) => {
        const id = nextId++;
        pending.set(id, resolveCall);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    onNotification(listener) {
      listeners.add(listener);
    },
    stderr: () => stderr,
    stop() {
      child.kill();
    },
  };
}

/**
 * The desktop shell's IPC as the renderer sees it: `invoke` for `engine_call` and the event
 * plugin, `transformCallback` for listeners. Runs in the page before any script.
 */
function shellShim() {
  const callbacks = new Map();
  const listeners = new Map();
  let nextCallback = 1;
  let nextEvent = 1;
  const emit = (event, payload) => {
    for (const { id, handler } of listeners.get(event) ?? []) {
      callbacks.get(handler)?.({ event, id, payload });
    }
  };
  window.__verdictEmit = emit;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event, id) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((listener) => listener.id !== id),
      );
    },
  };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { label: 'main', windowLabel: 'main' },
    },
    transformCallback(callback, once) {
      const id = nextCallback++;
      callbacks.set(id, (value) => {
        if (once) callbacks.delete(id);
        callback(value);
      });
      return id;
    },
    unregisterCallback(id) {
      callbacks.delete(id);
    },
    convertFileSrc(path) {
      return path;
    },
    async invoke(cmd, args) {
      if (cmd === 'plugin:event|listen') {
        const id = nextEvent++;
        listeners.set(args.event, [
          ...(listeners.get(args.event) ?? []),
          { id, handler: args.handler },
        ]);
        if (args.event === 'engine://status') {
          // The shell replays the sidecar status when a page loads.
          setTimeout(() => emit('engine://status', { state: 'running', instance: 1 }), 0);
        }
        return id;
      }
      if (cmd === 'plugin:event|unlisten') return null;
      if (cmd !== 'engine_call')
        throw { code: 'method_not_allowed', message: `${cmd} is not available` };
      const reply = await window.__verdictEngineCall(args.method, args.params ?? null);
      if (reply.error !== undefined) throw reply.error;
      return reply.result;
    },
  };
}

/** Collects screencast frames: `{ data: base64 PNG, at: seconds }`. */
async function startScreencast(page) {
  const session = await page.context().newCDPSession(page);
  const frames = [];
  session.on('Page.screencastFrame', (frame) => {
    frames.push({ data: frame.data, at: frame.metadata.timestamp ?? Date.now() / 1000 });
    void session
      .send('Page.screencastFrameAck', { sessionId: frame.sessionId })
      .catch(() => undefined);
  });
  await session.send('Page.startScreencast', {
    format: 'png',
    maxWidth: VIEWPORT.width,
    maxHeight: VIEWPORT.height,
    everyNthFrame: 1,
  });
  return {
    async stop() {
      await session.send('Page.stopScreencast').catch(() => undefined);
      return frames;
    },
  };
}

/** Keeps at most MAX_FPS frames per second; each kept frame lasts until the next one. */
function sample(frames) {
  const kept = [];
  for (const frame of frames) {
    const last = kept.at(-1);
    if (last === undefined || frame.at - last.at >= 1 / MAX_FPS) kept.push(frame);
    else kept[kept.length - 1] = { ...frame, at: last.at };
  }
  return kept.map((frame, index) => ({
    data: frame.data,
    duration: index + 1 < kept.length ? (kept[index + 1].at - frame.at) * 1000 : FINAL_HOLD_MS,
  }));
}

/**
 * Encodes frames in a blank page: each frame is scaled to OUTPUT, compared with the previous one,
 * and only its changed rectangle is encoded as a lossy WebP (unchanged frames extend the last).
 */
async function encode(browser, frames) {
  const page = await browser.newPage();
  await page.evaluate(({ width, height }) => {
    const full = new OffscreenCanvas(width, height);
    const context = full.getContext('2d', { alpha: false, willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    window.__encoder = { full, context, previous: null };
  }, OUTPUT);
  const out = [];
  for (const frame of frames) {
    const encoded = await page.evaluate(
      async ({ data, width, height, quality }) => {
        const state = window.__encoder;
        const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        state.context.drawImage(bitmap, 0, 0, width, height);
        const pixels = state.context.getImageData(0, 0, width, height).data;
        let box = { x0: 0, y0: 0, x1: width - 1, y1: height - 1 };
        if (state.previous !== null) {
          let x0 = width;
          let y0 = height;
          let x1 = -1;
          let y1 = -1;
          for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
              const i = (y * width + x) * 4;
              const delta =
                Math.abs(pixels[i] - state.previous[i]) +
                Math.abs(pixels[i + 1] - state.previous[i + 1]) +
                Math.abs(pixels[i + 2] - state.previous[i + 2]);
              if (delta > 24) {
                if (x < x0) x0 = x;
                if (x > x1) x1 = x;
                if (y < y0) y0 = y;
                if (y > y1) y1 = y;
              }
            }
          }
          if (x1 < 0) return null;
          box = { x0, y0, x1, y1 };
        }
        state.previous = pixels;
        // Offsets in an animated WebP are even.
        const x = box.x0 - (box.x0 % 2);
        const y = box.y0 - (box.y0 % 2);
        const w = box.x1 - x + 1;
        const h = box.y1 - y + 1;
        const crop = new OffscreenCanvas(w, h);
        crop.getContext('2d', { alpha: false }).drawImage(state.full, x, y, w, h, 0, 0, w, h);
        const blob = await crop.convertToBlob({ type: 'image/webp', quality });
        const buffer = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        for (let i = 0; i < buffer.length; i += 0x8000) {
          binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
        }
        return { x, y, width: w, height: h, webp: btoa(binary) };
      },
      { data: frame.data, ...OUTPUT, quality: QUALITY },
    );
    if (encoded === null) {
      if (out.length > 0) out[out.length - 1].duration += frame.duration;
      continue;
    }
    out.push({ ...encoded, webp: Buffer.from(encoded.webp, 'base64'), duration: frame.duration });
  }
  await page.close();
  return out;
}

/** Decodes the written file in the browser: frame count and the first frame's size. */
async function verify(browser, origin, file) {
  const page = await browser.newPage();
  await page.goto(`${origin}/__blank`);
  const { readFileSync } = await import('node:fs');
  const result = await page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const decoder = new ImageDecoder({ data: bytes, type: 'image/webp' });
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    const first = await decoder.decode({ frameIndex: 0 });
    const last = await decoder.decode({ frameIndex: track.frameCount - 1 });
    return {
      frames: track.frameCount,
      animated: track.animated,
      width: first.image.displayWidth,
      height: first.image.displayHeight,
      lastWidth: last.image.displayWidth,
    };
  }, readFileSync(file).toString('base64'));
  await page.close();
  return result;
}

async function pause(page, ms) {
  await page.waitForTimeout(ms);
}

async function main() {
  const { out } = parseArgs();
  for (const [file, hint] of [
    [join(distDir, 'index.html'), 'pnpm --filter @verdict/desktop build:renderer'],
    [cliEntry, 'pnpm build'],
  ]) {
    if (!existsSync(file)) throw new Error(`${file} is missing: run \`${hint}\``);
  }
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  const project = join(workDir, 'probe-app');
  const dataDir = join(workDir, 'data');
  const shared = join(workDir, 'shared');
  cpSync(join(repoRoot, 'fixtures', 'probe-app'), project, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(shared, { recursive: true });

  const engine = startEngine(dataDir);
  const ping = await engine.call('engine.ping', { message: 'demo' });
  if (ping.result === undefined) throw new Error(`the engine did not start: ${engine.stderr()}`);
  const { origin, server } = await serveRenderer();
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      colorScheme: 'dark',
      reducedMotion: 'no-preference',
    });
    const page = await context.newPage();
    let pickAnswer = null;
    await page.exposeFunction('__verdictEngineCall', async (method, params) => {
      if (method === 'shell.pickFolder') return { result: { path: pickAnswer } };
      if (method.startsWith('shell.')) {
        return { error: { code: 'method_not_allowed', message: `${method} is not in the demo` } };
      }
      const reply = await engine.call(method, params ?? undefined);
      if (reply.error !== undefined) {
        return {
          error: { code: 'engine_error', message: reply.error.message, engine: reply.error },
        };
      }
      return { result: reply.result };
    });
    engine.onNotification((notification) => {
      void page
        .evaluate((payload) => window.__verdictEmit?.('engine://event', payload), notification)
        .catch(() => undefined);
    });
    await page.addInitScript(shellShim);
    page.on('pageerror', (error) => log(`page error: ${error.message}`));

    await page.goto(`${origin}/`);
    await page.getByTestId('dashboard').waitFor({ timeout: 60_000 });
    await pause(page, 600);
    const recording = await startScreencast(page);
    await pause(page, 1200);

    // Choose the project folder, then Run Verdict.
    pickAnswer = project;
    await page.getByTestId('choose-folder').click();
    await page.getByTestId('project-card').waitFor();
    await pause(page, 1400);
    await page.getByTestId('run-verdict').click();

    // The trust prompt shows the folder and its scripts.
    await page.getByTestId('trust-and-launch').waitFor();
    await pause(page, 2200);
    await page.getByTestId('trust-and-launch').click();

    // The live run, then the finished report.
    await page.getByTestId('run-health').waitFor({ timeout: 180_000 });
    await pause(page, 2500);
    const tests = page.getByTestId('run-tab-tests');
    if ((await tests.count()) > 0) {
      await tests.click();
      await pause(page, 2200);
    }

    // Share report: a redacted HTML + JSON bundle in a folder of the user's choice.
    pickAnswer = shared;
    await page.getByTestId('share-report').click();
    await page.getByTestId('share-build').waitFor();
    await pause(page, 1500);
    await page.getByTestId('share-build').click();
    await page.getByTestId('share-directory').waitFor({ timeout: 60_000 });
    await pause(page, 2500);

    const frames = sample(await recording.stop());
    log(`${String(frames.length)} frame(s) sampled`);
    const encoded = await encode(browser, frames);
    const webp = animatedWebp({ ...OUTPUT, frames: encoded });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, webp);
    const check = await verify(browser, origin, out);
    const seconds = encoded.reduce((sum, frame) => sum + frame.duration, 0) / 1000;
    log(
      `wrote ${out}: ${(webp.length / 1024 / 1024).toFixed(2)} MiB, ${String(check.frames)} frame(s), ` +
        `${seconds.toFixed(1)} s, ${String(check.width)}x${String(check.height)}, animated ${String(check.animated)}`,
    );
    if (!check.animated || check.frames < 2) throw new Error('the recording is not animated');
    if (webp.length > MAX_BYTES) throw new Error('the recording is larger than 4 MiB');
  } finally {
    await browser.close();
    server.close();
    await Promise.race([
      engine.call('engine.shutdown', {}),
      new Promise((resolveWait) => setTimeout(resolveWait, 3000)),
    ]);
    engine.stop();
  }
}

await main();
