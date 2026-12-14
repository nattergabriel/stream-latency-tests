// Measures Quicly's public phone test (https://app.quicly.live/try) with the same clock
// blocks as measure.mjs.
//
// A second browser page stands in for the phone: its "camera" is a canvas that draws the
// wall clock as 24 black and white blocks, 30 times a second. The page publishes it the way
// a phone would, over the internet to the relay Quicly uses, and the laptop page plays it.
// For every new frame the laptop page draws, we read the blocks back and record how old
// the frame is. Both pages run on this machine, so they share one clock.
//
// Usage: npm install && node measure-quicly.mjs
// Results go to results/quicly-try-run<n>.json and into results/summary.json.

import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const RUNS = Number(process.env.RUNS ?? 3);
const WARMUP_S = 5;
const MEASURE_S = 20; // the phone test stops after 30 seconds
const BITS = 24;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * p)];

// The fake camera: the clock as blocks, in the same places as in measure.mjs.
function fakeCamera(BITS) {
  const c = document.createElement('canvas');
  c.width = 1280;
  c.height = 720;
  const g = c.getContext('2d');
  setInterval(() => {
    g.fillStyle = '#334';
    g.fillRect(0, 0, 1280, 720);
    g.fillStyle = '#000';
    g.fillRect(0, 0, 1280, 64);
    const now = Date.now() % 2 ** BITS;
    g.fillStyle = '#fff';
    for (let k = 0; k < BITS; k++) if (Math.floor(now / 2 ** k) % 2) g.fillRect(8 + k * 52, 8, 48, 48);
  }, 1000 / 30);
  const stream = c.captureStream(30);
  navigator.mediaDevices.getUserMedia = async () => stream;
}

// Runs inside the player's frame: reads the blocks from the player canvas on every
// animation frame and records the age of each new frame when it first appears.
function readPlayer(BITS) {
  window.samples = [];
  let last = -1;
  const find = (root) => {
    for (const e of root.querySelectorAll('*')) {
      if (e.tagName === 'CANVAS') return e;
      if (e.shadowRoot) {
        const c = find(e.shadowRoot);
        if (c) return c;
      }
    }
    return null;
  };
  const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const tick = () => {
    const canvas = find(document);
    if (canvas && canvas.width) {
      const { width: w, height: h } = canvas;
      probe.canvas.width = w;
      probe.canvas.height = h;
      probe.drawImage(canvas, 0, 0);
      let stamp = 0;
      const y = Math.round((32 / 720) * h);
      for (let k = 0; k < BITS; k++) {
        const x = Math.round(((8 + k * 52 + 24) / 1280) * w);
        const [r, g, b] = probe.getImageData(x, y, 1, 1).data;
        if (r + g + b > 384) stamp += 2 ** k;
      }
      if (stamp !== last && stamp !== 0) {
        last = stamp;
        const now = Date.now();
        const mod = 2 ** BITS;
        window.samples.push({ at: now, delayMs: (((now % mod) - stamp) % mod + mod) % mod });
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

async function runOnce(browser, run) {
  const laptop = await browser.newPage();
  await laptop.goto('https://app.quicly.live/try', { waitUntil: 'networkidle' });
  const code = (await laptop.evaluate(() => document.body.innerText)).match(/app\.quicly\.live\/try\/([a-z0-9]+)/)[1];

  const phoneContext = await browser.newContext({ permissions: ['camera'] });
  await phoneContext.addInitScript(fakeCamera, BITS);
  const phone = await phoneContext.newPage();
  await phone.goto(`https://app.quicly.live/try/${code}`, { waitUntil: 'networkidle' });
  await phone.getByRole('button', { name: 'Start camera' }).click();

  let frame;
  for (let i = 0; i < 300 && !frame; i++) {
    frame = laptop.frames().find((f) => f.url().includes('/embed'));
    await sleep(100);
  }
  await frame.waitForFunction(() => {
    const find = (root) => {
      for (const e of root.querySelectorAll('*')) {
        if (e.tagName === 'CANVAS') return e;
        if (e.shadowRoot && find(e.shadowRoot)) return true;
      }
      return null;
    };
    return !!find(document);
  }, null, { timeout: 30_000 });
  await frame.evaluate(readPlayer, BITS);
  await frame.waitForFunction(() => window.samples.length > 0, null, { timeout: 30_000 });
  await sleep(WARMUP_S * 1000);
  await frame.evaluate(() => (window.samples.length = 0));
  await sleep(MEASURE_S * 1000);
  const samples = await frame.evaluate(() => window.samples);
  await phoneContext.close();
  await laptop.close();

  // Ignore frames older than 10 s: a block misread while the picture is still blurry.
  const delays = samples.map((s) => s.delayMs).filter((d) => d < 10_000);
  return { setup: 'quicly-try', run, frames: delays.length, medianMs: median(delays), p10Ms: pct(delays, 0.1), p90Ms: pct(delays, 0.9), samples };
}

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream'] });
const resultsDir = join(here, 'results');
mkdirSync(resultsDir, { recursive: true });
const summaryFile = join(resultsDir, 'summary.json');
const summary = existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, 'utf8')) : { setups: {} };
const runs = [];
for (let run = 1; run <= RUNS; run++) {
  const r = await runOnce(browser, run);
  writeFileSync(join(resultsDir, `quicly-try-run${run}.json`), JSON.stringify(r));
  console.log(`quicly-try run ${run}: median ${r.medianMs} ms (p10 ${r.p10Ms}, p90 ${r.p90Ms}, ${r.frames} frames)`);
  const { samples, ...rest } = r;
  runs.push(rest);
  await sleep(3000);
}
summary.setups['quicly-try'] = {
  what: 'Quicly phone test: browser camera to the relay Quicly uses, played by the Quicly embed',
  browser: `${browser.browserType().name()} ${browser.version()}`,
  date: new Date().toISOString(),
  runs,
  medianOfRunsMs: median(runs.map((r) => r.medianMs)),
};
writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
await browser.close();
