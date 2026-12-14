// One SRT test run: a sender (ffmpeg, OBS or srt-live-transmit) calls through a
// UDP relay that adds delay and drops packets, to an srt-live-transmit listener.
// The relay notes when each video payload first reaches it, a tap notes when it
// comes out of the receiver, and the result is written as JSON.
//
//   node run.mjs --rtt 100 --loss 2 --latency 400 --seed 1 --out results/x.json
//
// --latency      ms, set on both ends (ffmpeg gets it in microseconds)
// --send-latency raw value for the sender's latency= parameter, to test units
// --recv-latency ms for the receiver, if it differs from --latency
// --burst        ms of outage, once every --burst-every seconds, on top of --loss

import dgram from "node:dgram";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: {
    rtt: { type: "string", default: "0" },
    loss: { type: "string", default: "0" },
    latency: { type: "string", default: "" },
    "send-latency": { type: "string", default: "" },
    "recv-latency": { type: "string", default: "" },
    burst: { type: "string", default: "0" },
    "burst-every": { type: "string", default: "10" },
    seed: { type: "string", default: "1" },
    duration: { type: "string", default: "60" },
    port: { type: "string", default: "21000" },
    sender: { type: "string", default: "ffmpeg" },
    trace: { type: "boolean", default: false },
    out: { type: "string" },
  },
});

const FFMPEG = "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg";
const SLT = "/opt/homebrew/bin/srt-live-transmit";
const rtt = Number(a.rtt);
const loss = Number(a.loss) / 100;
const burstMs = Number(a.burst);
const burstEvery = Number(a["burst-every"]) * 1000;
const duration = Number(a.duration);
const relayPort = Number(a.port);
const recvPort = relayPort + 1;
const tapPort = relayPort + 2;
const latency = a.latency === "" ? null : Number(a.latency);
const recvLatency = a["recv-latency"] !== "" ? Number(a["recv-latency"]) : latency;
const sendLatency =
  a["send-latency"] !== "" ? a["send-latency"] : latency === null ? null : String(latency * 1000);

// mulberry32: a small seeded generator, so a run can be repeated exactly
let s = Number(a.seed) >>> 0;
const rand = () => {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const now = () => performance.now();
const hash = (buf) => createHash("sha1").update(buf).digest("base64");
const sent = new Map(); // payload hash -> first time seen at the relay
const got = new Map(); // payload hash -> time out of the receiver
const copies = new Map(); // payload hash -> times it reached the relay
// Some payloads repeat in the stream (audio of a steady tone can). They carry
// different SRT sequence numbers and cannot be told apart at the output, so
// they are left out.
const seqOf = new Map();
const dupes = new Set();
// Every 188-byte MPEG-TS packet starts with the sync byte 0x47. Counting the
// ones that do not shows a sender that puts broken data on the wire.
let sentBadTs = 0;
let gotBadTs = 0;
const badTsPackets = (buf) => {
  let bad = 0;
  for (let i = 0; i < buf.length; i += 188) if (buf[i] !== 0x47) bad++;
  return bad;
};
let t0 = null;
let dropped = { up: 0, down: 0 };
let forwarded = { up: 0, down: 0 };

// Trouble starts 2 s after the first video packet, so it never hits the
// handshake; the first outage comes at 5 s.
const impaired = (t) => t0 !== null && t - t0 >= 2000;
const inBurst = (t) => burstMs > 0 && t0 !== null && t - t0 >= 5000 && (t - t0 - 5000) % burstEvery < burstMs;

let open = true;
const relay = dgram.createSocket("udp4");
let caller = null;
relay.on("message", (msg, rinfo) => {
  const t = now();
  const up = rinfo.port !== recvPort;
  if (up) caller = rinfo;
  // SRT data packets have the top bit of the first byte clear; the payload
  // follows a 16-byte header and is the same on every retransmission.
  if (up && (msg[0] & 0x80) === 0 && msg.length > 16) {
    if (t0 === null) t0 = t;
    const h = hash(msg.subarray(16));
    const seq = msg.readUInt32BE(0) & 0x7fffffff;
    if (!sent.has(h)) {
      sent.set(h, t);
      seqOf.set(h, seq);
      sentBadTs += badTsPackets(msg.subarray(16));
    } else if (seqOf.get(h) !== seq) dupes.add(h);
    copies.set(h, (copies.get(h) ?? 0) + 1);
  }
  const dir = up ? "up" : "down";
  if ((impaired(t) && rand() < loss) || inBurst(t)) {
    dropped[dir]++;
    return;
  }
  forwarded[dir]++;
  const to = up ? { port: recvPort, address: "127.0.0.1" } : caller;
  setTimeout(() => open && relay.send(msg, to.port, to.address), rtt / 2);
});
relay.bind(relayPort, "127.0.0.1");

const tap = dgram.createSocket("udp4");
tap.on("message", (msg) => {
  const h = hash(msg);
  if (!got.has(h)) gotBadTs += badTsPackets(msg);
  if (!got.has(h)) got.set(h, now());
});
tap.bind(tapPort, "127.0.0.1");

const statsFile = `/tmp/srt-stats-${relayPort}.json`;
if (existsSync(statsFile)) rmSync(statsFile);
const recvUri = `srt://127.0.0.1:${recvPort}?mode=listener${recvLatency === null ? "" : `&latency=${recvLatency}`}`;
const receiver = spawn(
  SLT,
  ["-a:no", "-s:250", "-f", "-pf:json", `-statsout:${statsFile}`, "-q", recvUri, `udp://127.0.0.1:${tapPort}`],
  { stdio: ["ignore", "ignore", "pipe"] },
);
process.on("exit", () => receiver.kill());
let recvErr = "";
receiver.stderr.on("data", (d) => (recvErr += d));

await new Promise((r) => setTimeout(r, 500));

const sendUri = `srt://127.0.0.1:${relayPort}?mode=caller&pkt_size=1316${sendLatency === null ? "" : `&latency=${sendLatency}`}`;
let sender = null;
if (a.sender === "ffmpeg") {
  sender = spawn(
    FFMPEG,
    ["-hide_banner", "-loglevel", "error", "-re", "-i", "source.mpegts", "-t", String(duration), "-c", "copy", "-f", "mpegts", sendUri],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
} else if (a.sender === "slt") {
  // srt-live-transmit takes ms; ffmpeg pushes the file into it over UDP
  const udpIn = relayPort + 3;
  const sltUri = `srt://127.0.0.1:${relayPort}?mode=caller${sendLatency === null ? "" : `&latency=${sendLatency}`}`;
  const slt = spawn(SLT, ["-a:no", "-q", `udp://127.0.0.1:${udpIn}`, sltUri], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 300));
  sender = spawn(
    FFMPEG,
    ["-hide_banner", "-loglevel", "error", "-re", "-i", "source.mpegts", "-t", String(duration), "-c", "copy", "-f", "mpegts", `udp://127.0.0.1:${udpIn}?pkt_size=1316`],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  sender.on("exit", () => setTimeout(() => slt.kill(), 3000));
}
// --sender obs: OBS is started by obs.sh and calls the relay port.

let sendErr = "";
sender?.stderr?.on("data", (d) => (sendErr += d));
if (sender) await new Promise((r) => sender.on("exit", r));
else await new Promise((r) => setTimeout(r, duration * 1000 + 2000));

await new Promise((r) => setTimeout(r, Math.max(2000, (recvLatency ?? 120) + rtt * 4 + 1000)));
receiver.kill();
open = false;
relay.close();
tap.close();
await new Promise((r) => setTimeout(r, 300));

// Results
// The first 3 s are left out, and so is the end: when the sender closes,
// the packets still on their way or waiting in the receiver's buffer are
// thrown away, which says nothing about the link.
const lastSeen = Math.max(...sent.values());
const tail = (recvLatency ?? 120) + rtt + 1000;
const delivered = []; // [ms since start, delay]
const missing = [];
for (const [h, t] of sent) {
  if (t - t0 < 3000 || lastSeen - t < tail || dupes.has(h)) continue;
  const o = got.get(h);
  if (o === undefined) missing.push(t - t0);
  else delivered.push([t - t0, o - t, copies.get(h)]);
}
const delays = delivered.map(([, d]) => d).sort((x, y) => x - y);
const q = (p) => (delays.length ? delays[Math.min(delays.length - 1, Math.floor(p * delays.length))] : null);
const medianDelay = q(0.5);
// A packet that comes out more than 50 ms after the usual delay was held up:
// the picture stalls until it arrives.
const late = delivered.filter(([, d]) => d > medianDelay + 50).map(([t]) => t);
missing.sort((x, y) => x - y);
late.sort((x, y) => x - y);
// A glitch: missing or late packets less than 500 ms apart count as one.
let glitches = 0;
let last = -Infinity;
for (const m of [...missing, ...late].sort((x, y) => x - y)) {
  if (m - last > 500) glitches++;
  last = m;
}
let stats = [];
if (existsSync(statsFile)) {
  const raw = readFileSync(statsFile, "utf8");
  stats = raw
    .split(/\n(?=\{)/)
    .map((x) => {
      try {
        return JSON.parse(x.replace(/,\s*$/, ""));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
const lastStats = stats.at(-1) ?? null;
const span = sent.size ? (lastSeen - t0 - 3000 - tail) / 1000 : 0;

const result = {
  config: {
    sender: a.sender,
    rtt,
    lossPercent: Number(a.loss),
    burstMs,
    burstEverySec: burstEvery / 1000,
    latency,
    sendLatencyParam: sendLatency,
    recvLatency,
    seed: Number(a.seed),
    duration,
  },
  packets: delivered.length + missing.length,
  delivered: delivered.length,
  lostForGood: missing.length,
  late: late.length,
  glitches,
  badTsPackets: { sent: sentBadTs, received: gotBadTs },
  repeatedPayloads: dupes.size,
  missingAtMs: missing.map(Math.round),
  lateAtMs: late.map(Math.round),
  ...(a.trace ? { trace: delivered.map(([t, d, c]) => [Math.round(t), Math.round(d), c]) } : {}),
  seconds: Math.round(span * 10) / 10,
  delayMs: { median: q(0.5), p99: q(0.99), max: delays.at(-1) ?? null },
  relay: { dropped, forwarded },
  receiverStats: lastStats,
  errors: { sender: sendErr.trim(), receiver: recvErr.trim() },
};
const json = JSON.stringify(result, null, 2);
if (a.out) writeFileSync(a.out, json);
console.log(
  JSON.stringify({
    ...result.config,
    packets: result.packets,
    lostForGood: result.lostForGood,
    late: result.late,
    glitches,
    delay: result.delayMs,
  }),
);
