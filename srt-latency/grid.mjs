// Runs every test in the grid through run.mjs, a few at a time, and skips the
// ones that already have a result file. node grid.mjs [random|burst|all]

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";

const which = process.argv[2] ?? "all";
const seeds = [1, 2, 3];
const jobs = [];

if (which === "random" || which === "all") {
  for (const rtt of [20, 100, 250])
    for (const loss of [1, 5]) {
      const latencies = [1, 2, 3, 4, 6].map((m) => m * rtt);
      if (rtt > 20) latencies.push(120);
      for (const latency of latencies)
        for (const seed of seeds)
          jobs.push({ name: `rtt${rtt}-loss${loss}-lat${latency}-s${seed}`, args: ["--rtt", rtt, "--loss", loss, "--latency", latency, "--seed", seed] });
    }
}

if (which === "control" || which === "all") {
  // A clean link: anything late or lost here is noise from the test machine
  for (const seed of seeds)
    jobs.push({ name: `rtt100-loss0-lat400-s${seed}`, args: ["--rtt", 100, "--loss", 0, "--latency", 400, "--seed", seed] });
}

if (which === "burst" || which === "all") {
  // A 300 ms outage every 10 s, as on a Wi-Fi or mobile link that drops out
  for (const latency of [200, 400, 500, 600, 800, 1000])
    for (const seed of seeds)
      jobs.push({ name: `rtt100-burst300-lat${latency}-s${seed}`, args: ["--rtt", 100, "--burst", 300, "--latency", latency, "--seed", seed] });
}

mkdirSync("results", { recursive: true });
const todo = jobs.filter((j) => !existsSync(`results/${j.name}.json`));
console.log(`${todo.length} of ${jobs.length} runs to do`);

const slots = 4;
let next = 0;
async function worker(slot) {
  while (next < todo.length) {
    const j = todo[next++];
    const port = 22000 + slot * 10;
    await new Promise((resolve) => {
      const p = spawn("node", ["run.mjs", ...j.args.map(String), "--port", String(port), "--out", `results/${j.name}.json`], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("exit", () => {
        try {
          const r = JSON.parse(out);
          console.log(`${j.name}: lost ${r.lostForGood}, late ${r.late}, glitches ${r.glitches}, median delay ${Math.round(r.delay.median)} ms`);
        } catch {
          console.log(`${j.name}: no result`);
        }
        resolve();
      });
    });
  }
}
await Promise.all(Array.from({ length: slots }, (_, i) => worker(i)));
