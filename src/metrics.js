import { monitorEventLoopDelay } from 'node:perf_hooks';

const bounds = [1, 5, 10, 25, 50, 100, 250, 500, 1000];
const prefix = 'krikbuzz_';

export function createMetrics() {
  const counters = new Map();
  const timings = new Map();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();

  function increment(name, by = 1) {
    counters.set(name, (counters.get(name) ?? 0) + by);
  }

  function observe(name, milliseconds) {
    if (!timings.has(name)) timings.set(name, { count: 0, sum: 0, buckets: bounds.map(() => 0) });
    const histogram = timings.get(name);
    histogram.count++;
    histogram.sum += milliseconds;
    bounds.forEach((bound, index) => {
      if (milliseconds <= bound) histogram.buckets[index]++;
    });
  }

  function render(gauges) {
    const lines = [];
    for (const [name, value] of Object.entries({ ...gauges, event_loop_p99_ms: loop.percentile(99) / 1e6 })) {
      lines.push(`# TYPE ${prefix}${name} gauge`, `${prefix}${name} ${value}`);
    }
    for (const [name, value] of counters) lines.push(`# TYPE ${prefix}${name} counter`, `${prefix}${name} ${value}`);
    for (const [name, histogram] of timings) {
      const metric = prefix + name;
      lines.push(`# TYPE ${metric} histogram`);
      bounds.forEach((bound, index) => lines.push(`${metric}_bucket{le="${bound}"} ${histogram.buckets[index]}`));
      lines.push(`${metric}_bucket{le="+Inf"} ${histogram.count}`, `${metric}_sum ${histogram.sum}`, `${metric}_count ${histogram.count}`);
    }
    return lines.join('\n') + '\n';
  }

  return { increment, observe, render, close: () => loop.disable() };
}
