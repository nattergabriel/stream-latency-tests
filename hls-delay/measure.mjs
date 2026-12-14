// Measures how far an HLS live stream runs behind the clock, end to end on one machine.
//
// ffmpeg makes a test picture and stamps the time each frame was made into it, as 24 black
// and white blocks (the wall clock in milliseconds, binary). x264 encodes it, ffmpeg's HLS
// muxer cuts segments, a local server serves them, and Chromium plays them with hls.js at
// its default settings. For every frame shown, the page reads the blocks back and records
// how old the frame is. Everything runs on one machine with one clock, so there is no
// network delay: what is left is the encoder, the segmenting and the player's buffer.
//
// Usage: npm install && node measure.mjs [setup ...]
// Results go to results/<setup>-run<n>.json and a summary to results/summary.json.

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const FPS = 30;
const BITS = 24;
const RUNS = Number(process.env.RUNS ?? 3);
const WARMUP_S = 10;
const MEASURE_S = Number(process.env.MEASURE_S ?? 40);

// seg: target segment length in seconds; gop: keyframe interval in seconds.
const SETUPS = {
  'seg6-gop2': { seg: 6, gop: 2 },
  'seg2-gop2': { seg: 2, gop: 2 },
  'seg1-gop1': { seg: 1, gop: 1 },
  'seg2-gop4': { seg: 2, gop: 4 },
  'seg1-gop1-zerolatency': { seg: 1, gop: 1, zerolatency: true },
  // A viewer whose connection stalls for 8 s once, on the default 6 s segments.
  'seg6-gop2-stall': { seg: 6, gop: 2, stallAtS: 20, stallS: 8 },
  // The same 8 s stall on 1 s segments, where the player holds only about 3 s.
  'seg1-gop1-stall': { seg: 1, gop: 1, stallAtS: 15, stallS: 8 },
};

// One white block per bit, on a black strip across the top of the picture.
function stampFilter() {
  const boxes = [`drawbox=x=0:y=0:w=1280:h=64:color=black:t=fill`];
  for (let k = 0; k < BITS; k++) {
    boxes.push(
      `drawbox=x=${8 + k * 52}:y=8:w=48:h=48:color=white:t=fill:enable='mod(floor(t*1000/pow(2,${k})),2)'`,
    );
  }
  return `${boxes.join(',')},setpts=N/(${FPS}*TB)`;
}

function startFfmpeg(outDir, { seg, gop, zerolatency }) {
  const args = [
    '-hide_banner', '-loglevel', 'error',
    // Each frame gets the wall clock of the moment it is made as its timestamp.
    '-use_wallclock_as_timestamps', '1',
    '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=${FPS},realtime`,
    '-copyts',
    '-vf', stampFilter(),
    '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-preset', 'veryfast', ...(zerolatency ? ['-tune', 'zerolatency'] : []),
    '-g', String(gop * FPS), '-keyint_min', String(gop * FPS), '-sc_threshold', '0',
    '-b:v', '3M', '-maxrate', '3M', '-bufsize', '6M', '-pix_fmt', 'yuv420p',
    '-f', 'hls', '-hls_time', String(seg), '-hls_list_size', '6',
    '-hls_flags', 'delete_segments+independent_segments',
    join(outDir, 'live.m3u8'),
  ];
  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  ff.stderr.on('data', (d) => process.stderr.write(`ffmpeg: ${d}`));
  return ff;
}

const TYPES = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.html': 'text/html',
  '.js': 'text/javascript',
};

function startServer(outDir) {
  const hlsJs = join(here, 'node_modules/hls.js/dist/hls.min.js');
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const file =
      path === '/' ? join(here, 'player.html') : path === '/hls.min.js' ? hlsJs : join(outDir, path.slice(1));
    if (!existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForPlaylist(outDir, segments) {
  for (let i = 0; i < 600; i++) {
    const file = join(outDir, 'live.m3u8');
    if (existsSync(file) && (readFileSync(file, 'utf8').match(/#EXTINF/g) ?? []).length >= segments) return;
    await sleep(100);
  }
  throw new Error('no playlist from ffmpeg');
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * p)];

async function runOnce(browser, name, setup, run) {
  const outDir = mkdtempSync(join(tmpdir(), 'stream-delay-'));
  const ff = startFfmpeg(outDir, setup);
  const server = await startServer(outDir);
  try {
    // Start the viewer once the playlist holds three segments, as a viewer joining a running stream would.
    await waitForPlaylist(outDir, 3);
    const page = await browser.newPage();
    page.on('console', (m) => m.type() === 'error' && console.error(`page: ${m.text()}`));
    let stalled = false;
    if (setup.stallAtS) {
      await page.route(/\.ts$/, async (route) => {
        while (stalled) await sleep(100);
        await route.continue();
      });
    }
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => window.samples.length > 0, null, { timeout: 60_000 });
    await sleep(WARMUP_S * 1000);
    await page.evaluate(() => (window.samples.length = 0));
    const marks = [];
    const start = Date.now();
    while (Date.now() - start < MEASURE_S * 1000) {
      const t = (Date.now() - start) / 1000;
      if (setup.stallAtS && !stalled && t >= setup.stallAtS && t < setup.stallAtS + setup.stallS) {
        stalled = true;
        marks.push({ at: Date.now(), event: 'stall start' });
      }
      if (stalled && t >= setup.stallAtS + setup.stallS) {
        stalled = false;
        marks.push({ at: Date.now(), event: 'stall end' });
      }
      await sleep(200);
    }
    const samples = await page.evaluate(() => window.samples);
    await page.close();
    const delays = samples.map((s) => s.delayMs);
    const result = {
      setup: name,
      ...setup,
      run,
      frames: delays.length,
      medianMs: median(delays),
      p10Ms: pct(delays, 0.1),
      p90Ms: pct(delays, 0.9),
      marks,
      samples,
    };
    if (setup.stallAtS) {
      const stallStart = marks.find((m) => m.event === 'stall start')?.at ?? Infinity;
      const before = samples.filter((s) => s.at < stallStart).map((s) => s.delayMs);
      const after = samples.filter((s) => s.at > stallStart + (setup.stallS + 6) * 1000).map((s) => s.delayMs);
      result.beforeStallMs = median(before);
      result.afterStallMs = median(after);
    }
    return result;
  } finally {
    ff.kill('SIGINT');
    server.close();
    await sleep(500);
    rmSync(outDir, { recursive: true, force: true });
  }
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SETUPS);
const browser = await chromium.launch({ channel: process.env.CHANNEL || undefined });
const resultsDir = join(here, 'results');
mkdirSync(resultsDir, { recursive: true });
const summaryFile = join(resultsDir, 'summary.json');
const summary = existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, 'utf8')) : { setups: {} };
summary.environment = {
  date: new Date().toISOString(),
  ffmpeg: execFileSync('ffmpeg', ['-version']).toString().split('\n')[0],
  hlsjs: JSON.parse(readFileSync(join(here, 'node_modules/hls.js/package.json'), 'utf8')).version,
  browser: `${browser.browserType().name()} ${browser.version()}`,
  machine: `${execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string']).toString().trim()}, macOS ${execFileSync('sw_vers', ['-productVersion']).toString().trim()}`,
  runs: RUNS,
  warmupS: WARMUP_S,
  measureS: MEASURE_S,
};
for (const name of names) {
  const runs = [];
  for (let run = 1; run <= RUNS; run++) {
    const r = await runOnce(browser, name, SETUPS[name], run);
    writeFileSync(join(resultsDir, `${name}-run${run}.json`), JSON.stringify(r));
    const extra = r.beforeStallMs != null ? `, before stall ${r.beforeStallMs} ms, after ${r.afterStallMs} ms` : '';
    console.log(`${name} run ${run}: median ${r.medianMs} ms (p10 ${r.p10Ms}, p90 ${r.p90Ms}, ${r.frames} frames)${extra}`);
    const { samples, ...rest } = r;
    runs.push(rest);
  }
  summary.setups[name] = { ...SETUPS[name], runs, medianOfRunsMs: median(runs.map((r) => r.medianMs)) };
  writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
}
await browser.close();
