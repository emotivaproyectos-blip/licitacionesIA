import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { randomInt } from 'node:crypto';

const [origin, encodedPaths, workers, seconds] = process.argv.slice(2);
const paths = JSON.parse(encodedPaths);
const agent = new http.Agent({ keepAlive: true, maxSockets: Number(workers) });
const latency = [];
let errors = 0;
let sentRequests = 0;
const firstClient = randomInt(2 ** 24);
const cpuStart = process.cpuUsage();
const start = performance.now();
const end = start + Number(seconds) * 1000;

function request(path) {
  return new Promise((resolve) => {
    const sent = performance.now();
    // The local harness acts as a trusted proxy and simulates a pool of clients.
    const client = (firstClient + Math.floor(sentRequests++ / 48)) % (2 ** 24);
    const headers = {
      'Accept-Encoding': 'identity',
      'X-Forwarded-For': `10.${client >>> 16}.${(client >>> 8) & 255}.${client & 255}`,
    };
    const req = http.get(origin + path, { agent, headers }, (res) => {
      res.resume();
      res.once('error', () => resolve(false));
      res.once('end', () => {
        if (res.statusCode !== 200) return resolve(false);
        latency.push(performance.now() - sent);
        resolve(true);
      });
    });
    req.once('error', () => resolve(false));
    req.setTimeout(5000, () => req.destroy());
  });
}

await Promise.all(Array.from({ length: Number(workers) }, async (_, worker) => {
  let index = worker;
  while (performance.now() < end) {
    if (!await request(paths[index % paths.length])) errors += 1;
    index += 1;
  }
}));
const elapsed = (performance.now() - start) / 1000;
const cpu = process.cpuUsage(cpuStart);
agent.destroy();
latency.sort((a, b) => a - b);
const percentile = (p) => latency[Math.ceil(latency.length * p) - 1] ?? null;
console.log(JSON.stringify({
  successful: latency.length, errors, seconds: elapsed, rps: latency.length / elapsed,
  p50_ms: percentile(0.5), p95_ms: percentile(0.95), p99_ms: percentile(0.99),
  client_cpu_cores: (cpu.user + cpu.system) / 1e6 / elapsed,
}));
