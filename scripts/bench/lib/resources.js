'use strict';

const { monitorEventLoopDelay } = require('node:perf_hooks');

const mb = bytes => Math.round((bytes / 1048576) * 10) / 10;

// Samples memory every intervalMs and the event loop delay while a benchmark group runs.
// stop() returns peak and end memory, CPU time used and event loop delay (ms).
function startSampler({ intervalMs = 500 } = {}) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const startCpu = process.cpuUsage();
  const startedAt = performance.now();
  const start = process.memoryUsage();
  let rssPeak = start.rss, heapPeak = start.heapUsed;
  const timer = setInterval(() => {
    const now = process.memoryUsage();
    rssPeak = Math.max(rssPeak, now.rss);
    heapPeak = Math.max(heapPeak, now.heapUsed);
  }, intervalMs);
  timer.unref?.();
  return function stop() {
    clearInterval(timer);
    delay.disable();
    const end = process.memoryUsage();
    const cpu = process.cpuUsage(startCpu);
    const wallMs = performance.now() - startedAt;
    return {
      wallMs: Math.round(wallMs),
      rssStartMb: mb(start.rss), rssEndMb: mb(end.rss), rssPeakMb: mb(Math.max(rssPeak, end.rss)),
      heapStartMb: mb(start.heapUsed), heapEndMb: mb(end.heapUsed), heapPeakMb: mb(Math.max(heapPeak, end.heapUsed)),
      cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000),
      cpuShare: wallMs ? Math.round(((cpu.user + cpu.system) / 1000 / wallMs) * 1000) / 1000 : null,
      eventLoopP50Ms: Math.round(delay.percentile(50) / 1e4) / 100,
      eventLoopP95Ms: Math.round(delay.percentile(95) / 1e4) / 100,
      eventLoopMaxMs: Math.round(delay.max / 1e4) / 100,
    };
  };
}

module.exports = { startSampler };
