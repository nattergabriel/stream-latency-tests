// Sums up results/*.json: per setup, the median of the three runs, with the
// lowest and highest run in brackets. Prints a Markdown table.

import { readFileSync, readdirSync } from "node:fs";

const runs = readdirSync("results")
  .filter((f) => /^rtt.*\.json$/.test(f))
  .map((f) => JSON.parse(readFileSync(`results/${f}`, "utf8")))
  .filter((r) => r.packets > 1000);

// Glitches from lost packets only: missing packets less than 500 ms apart
// count as one. Late packets are counted apart, because the clean-link control
// runs show the test machine itself makes a few packets look late.
const lossGlitches = (r) => {
  let n = 0;
  let last = -Infinity;
  for (const m of r.missingAtMs) {
    if (m - last > 500) n++;
    last = m;
  }
  return n;
};

const groups = new Map();
for (const r of runs) {
  const c = r.config;
  const key = `${c.rtt}|${c.burstMs ? `${c.burstMs} ms outage every ${c.burstEverySec} s` : `${c.lossPercent} %`}|${c.latency}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(r);
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const fmt = (xs, d = 0) => {
  const m = median(xs).toFixed(d);
  const lo = Math.min(...xs).toFixed(d);
  const hi = Math.max(...xs).toFixed(d);
  return lo === hi ? m : `${m} (${lo} to ${hi})`;
};

const rows = [...groups.entries()]
  .map(([key, rs]) => {
    const [rtt, loss, latency] = key.split("|");
    return { rtt: Number(rtt), loss, latency: Number(latency), rs };
  })
  .sort((a, b) => a.loss.localeCompare(b.loss) || a.rtt - b.rtt || a.latency - b.latency);

console.log("| Round trip | Loss | Latency | × RTT | Runs | Loss glitches per minute | Lost per minute | Late per minute | Median delay | Worst delay |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const { rtt, loss, latency, rs } of rows) {
  const perMin = (f) => rs.map((r) => (f(r) / r.seconds) * 60);
  console.log(
    `| ${rtt} ms | ${loss} | ${latency} ms | ${(latency / rtt).toFixed(1)} | ${rs.length} | ${fmt(perMin(lossGlitches), 1)} | ${fmt(perMin((r) => r.lostForGood), 1)} | ${fmt(perMin((r) => r.late), 1)} | ${fmt(rs.map((r) => r.delayMs.median))} ms | ${fmt(rs.map((r) => r.delayMs.max))} ms |`,
  );
}
