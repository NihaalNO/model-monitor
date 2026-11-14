// Evidence-based analysis of imported or captured profiler reports.
//
// Every derived label is traceable to the profiler counters that produced it.
// Counters are matched by Nsight Compute's metric naming convention only;
// kernel names, model names and GGUF quantization labels are never used to
// infer arithmetic precision or tensor-core use. A missing counter is reported
// as unavailable, never as zero.
import type { AnalysisSession, Kernel, ProfileReport, Trial } from './profiling';
import { aggregate, statistics } from './profiling';
import type { Snapshot } from './types';

export interface Evidence { counter: string; unit: string; launches: number; total: number; mean: number; max: number }

/** Aggregates every counter whose original name matches, grouped by name and unit. */
export function evidence(kernels: Kernel[], test: RegExp): Evidence[] {
  const groups = new Map<string, number[]>();
  for (const k of kernels) for (const c of k.counters) {
    if (c.value === null || !test.test(c.original_name)) continue;
    const key = c.original_name + '\u0000' + c.unit;
    groups.set(key, [...(groups.get(key) ?? []), c.value]);
  }
  return [...groups.entries()].map(([key, values]) => {
    const [counter, unit] = key.split('\u0000');
    const total = values.reduce((a, b) => a + b, 0);
    return { counter, unit, launches: values.length, total, mean: total / values.length, max: Math.max(...values) };
  }).sort((a, b) => a.counter.localeCompare(b.counter));
}
/** Percentages and rates are averaged across launches; counts and bytes are summed. */
export const isRate = (unit: string) => unit === '%' || unit.endsWith('/s');
export const headline = (e: Evidence) => isRate(e.unit) ? e.mean : e.total;
/** Human-readable value in a scaled unit; the exact normalized value stays in the raw counters and exports. */
export function formatValue(n: number | null | undefined, unit = ''): string {
  if (n == null) return 'Unavailable';
  const show = (v: number, u: string) => `${v.toLocaleString(undefined, { maximumFractionDigits: v >= 100 ? 0 : v >= 10 ? 1 : 2 })} ${u}`.trim();
  if (unit === 's') return n === 0 ? '0 s' : n < 1e-3 ? show(n * 1e6, 'µs') : n < 1 ? show(n * 1e3, 'ms') : show(n, 's');
  if (unit === 'bytes' || unit === 'B/s') {
    const suffix = unit === 'B/s' ? '/s' : '';
    const steps: [number, string][] = [[1024 ** 3, 'GiB'], [1024 ** 2, 'MiB'], [1024, 'KiB']];
    for (const [size, name] of steps) if (n >= size) return show(n / size, name + suffix);
    return show(n, 'bytes' + suffix);
  }
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${unit}`.trim();
}

export interface MathPath { id: string; label: string; evidence: Evidence[]; note: string }
const MATH_RULES: { id: string; label: string; test: RegExp; note: string }[] = [
  { id: 'float', label: 'Floating-point execution', test: /_ops?_[fdh](add|mul|fma)|pipe_(fma|fp16|fp64|fpu)/, note: 'Any floating-point instruction or pipe counter.' },
  { id: 'fp32', label: 'FP32 instructions', test: /_ops?_f(add|mul|fma)/, note: 'Single-precision add, multiply and fused multiply-add instruction counters.' },
  { id: 'fp16', label: 'FP16 instructions', test: /_ops?_h(add|mul|fma)|pipe_fp16/, note: 'Half-precision instruction or FP16 pipe counters.' },
  { id: 'int', label: 'Integer instructions', test: /pipe_alu|_ops?_i(add|mul)|op_imma/, note: 'Arithmetic-logic-unit pipe and integer instruction counters.' },
  { id: 'matmul', label: 'Matrix multiply-accumulate instructions', test: /op_[hid]mma/, note: 'Matrix multiply-accumulate instruction counters. Matrix multiplication implemented with other instructions is not included.' },
  { id: 'tensor', label: 'Tensor-core instructions', test: /pipe_tensor/, note: 'Tensor pipe instruction counters only; a kernel name does not establish tensor-core use.' },
  { id: 'convert', label: 'Data-conversion instructions', test: /conversion|_ops?_cvt/, note: 'Conversion instruction counters. These are not attributed to dequantization of quantized weights.' },
  { id: 'memory', label: 'Memory load/store instructions', test: /op_(global|local|shared)_(ld|st)|op_memory|pipe_lsu/, note: 'Load and store instruction counters.' },
  { id: 'stall', label: 'Memory-related stalls', test: /stalled_long_scoreboard/, note: 'Warps stalled waiting on a memory operand (long scoreboard).' },
  { id: 'occupancy', label: 'Achieved occupancy', test: /warps_active/, note: 'Active warps relative to the sustained peak.' },
  { id: 'duration', label: 'Kernel execution duration', test: /^gpu__time_duration/, note: 'Collected kernel duration under instrumentation.' },
];
const INSTRUCTION = /^(sm__|smsp__|gpu__)/;
/** One row per pathway; an empty evidence list means the report has no supporting counter. */
export function mathPaths(kernels: Kernel[]): MathPath[] {
  const scoped = kernels.map(k => ({ ...k, counters: k.counters.filter(c => INSTRUCTION.test(c.original_name)) }));
  return MATH_RULES.map(rule => ({ id: rule.id, label: rule.label, note: rule.note, evidence: evidence(scoped, rule.test) }));
}
/** Pathway labels with measured, non-zero evidence in the given launches. */
export function measuredPaths(kernels: Kernel[]): string[] {
  return mathPaths(kernels).filter(p => !['occupancy', 'duration', 'stall'].includes(p.id) && p.evidence.some(e => e.total > 0)).map(p => p.label.replace(' instructions', '').replace(' execution', ''));
}

export interface MemoryGroup { id: string; label: string; scope: string; evidence: Evidence[] }
const MEMORY_RULES: { id: string; label: string; scope: string; test: RegExp }[] = [
  { id: 'dram-bytes', label: 'Device DRAM bytes transferred', scope: 'Measured by the profiler for the collected launches. Aggregate traffic: weights, activations, KV cache and temporary buffers together.', test: /^dram__bytes(_read|_write)?\.sum$/ },
  { id: 'dram-rate', label: 'Device DRAM throughput', scope: 'Measured bytes per second during each collected launch, under instrumentation.', test: /^dram__bytes.*per_second$/ },
  { id: 'dram-peak', label: 'DRAM throughput relative to sustained peak', scope: 'A percentage of the device peak as reported by the profiler; not a byte rate.', test: /^gpu__dram_throughput|^dram__.*pct/ },
  { id: 'l2-hit', label: 'L2 cache hit rate', scope: 'Reported by the profiler for the collected launches.', test: /^lts__.*hit_rate/ },
  { id: 'l2-activity', label: 'L2 cache activity', scope: 'L2 sector, request and byte counters.', test: /^lts__(?!.*hit_rate)/ },
  { id: 'stalls', label: 'Memory-related stalls', scope: 'Warps stalled waiting on a memory operand.', test: /stalled_long_scoreboard/ },
];
export function memoryGroups(kernels: Kernel[]): MemoryGroup[] {
  return MEMORY_RULES.map(rule => ({ id: rule.id, label: rule.label, scope: rule.scope, evidence: evidence(kernels, rule.test) }));
}

/** Kernels whose own name identifies attention work. Kernels that perform attention under another name are not found. */
export function attentionKernels(kernels: Kernel[]) {
  return aggregate(kernels.filter(k => /attn|attention|soft_?max/i.test(k.name))).sort((a, b) => (b.total ?? -1) - (a.total ?? -1));
}

export interface Finding {
  id: string; title: string; kind: 'measured' | 'estimated';
  measurements: string[]; source: string; method: string; explanation: string;
  confidence: 'Low' | 'Moderate'; limitations: string; next: string;
}
const INSTRUMENTED = 'Collected under profiler instrumentation and replay, for the selected launches only; timings are not normal inference throughput.';
const fmt = (n: number, digits = 1) => n.toLocaleString(undefined, { maximumFractionDigits: digits });
const describe = (e: Evidence) => `${e.counter}: ${isRate(e.unit) ? `mean ${fmt(e.mean)} ${e.unit}, max ${fmt(e.max)} ${e.unit}` : `${fmt(e.total, 0)} ${e.unit}`.trim()} across ${e.launches} launch${e.launches === 1 ? '' : 'es'}`;

/** Findings supported by profiler counters. An empty result means insufficient profiling evidence. */
export function profileFindings(report: ProfileReport): Finding[] {
  const k = report.kernels;
  const out: Finding[] = [];
  const pct = (test: RegExp) => evidence(k, test).filter(e => e.unit === '%');
  const source = 'Nsight Compute counters in the selected report';
  for (const e of pct(/^sm__warps_active.*pct_of_peak/)) if (e.mean < 50) out.push({
    id: 'occupancy', title: 'Low achieved occupancy', kind: 'measured', measurements: [describe(e)], source,
    method: 'Unweighted mean of the per-launch occupancy counter; flagged below 50%.',
    explanation: 'Launch dimensions, register use or shared-memory limits may be restricting the number of active warps.',
    confidence: 'Low', limitations: INSTRUMENTED + ' Not weighted by kernel duration.',
    next: 'Compare launch grid and block sizes with the occupancy limits reported for the slowest kernels.',
  });
  for (const e of pct(/^sm__throughput.*pct_of_peak/)) if (e.mean >= 80) out.push({
    id: 'compute', title: 'Compute throughput near its sustained peak', kind: 'measured', measurements: [describe(e)], source,
    method: 'Unweighted mean of the per-launch compute-throughput counter; flagged at or above 80%.',
    explanation: 'The collected kernels may be limited by the rate at which the streaming multiprocessors execute instructions.',
    confidence: 'Low', limitations: INSTRUMENTED + ' A high average can coexist with other limits in individual kernels.',
    next: 'Inspect the instruction mix and pipe utilization of the longest kernels.',
  });
  for (const e of pct(/^gpu__dram_throughput|^dram__.*pct_of_peak/)) if (e.mean >= 80) out.push({
    id: 'bandwidth', title: 'Device memory throughput near its sustained peak', kind: 'measured', measurements: [describe(e)], source,
    method: 'Unweighted mean of the per-launch DRAM throughput counter; flagged at or above 80%.',
    explanation: 'The collected kernels may be limited by how fast data moves to and from device memory.',
    confidence: 'Low', limitations: INSTRUMENTED + ' Aggregate traffic cannot be attributed to model weights.',
    next: 'Compare DRAM bytes and L2 hit rate across kernels, and repeat with a smaller context.',
  });
  for (const e of pct(/^lts__.*hit_rate/)) if (e.mean < 50) out.push({
    id: 'cache', title: 'Low L2 cache hit rate', kind: 'measured', measurements: [describe(e)], source,
    method: 'Unweighted mean of the per-launch L2 hit-rate counter; flagged below 50%.',
    explanation: 'Many memory accesses in the collected kernels may be served from device memory rather than cache.',
    confidence: 'Low', limitations: INSTRUMENTED + ' Replay can itself change cache state.',
    next: 'Check memory-stall and DRAM counters for the same kernels.',
  });
  for (const e of evidence(k, /stalled_long_scoreboard/).filter(e => e.unit === '%')) if (e.mean >= 30) out.push({
    id: 'stalls', title: 'Warps frequently stalled on memory operands', kind: 'measured', measurements: [describe(e)], source,
    method: 'Unweighted mean of the per-launch long-scoreboard stall counter; flagged at or above 30%.',
    explanation: 'The collected kernels may be waiting on memory loads more than on computation.',
    confidence: 'Low', limitations: INSTRUMENTED, next: 'Inspect cache hit rates and access patterns of the affected kernels.',
  });
  const durations = k.flatMap(x => x.counters.filter(c => c.original_name === 'gpu__time_duration.sum' && c.unit === 's' && c.value !== null).map(c => c.value!));
  const stats = statistics(durations);
  if (stats && stats.count >= 100 && stats.median < 20e-6) out.push({
    id: 'launch', title: 'Many very short kernel launches', kind: 'measured', source,
    measurements: [`gpu__time_duration.sum: median ${fmt(stats.median * 1e6)} µs across ${stats.count} timed launches`],
    method: 'Median collected duration over at least 100 timed launches; flagged below 20 µs.',
    explanation: 'Per-launch overhead may be a meaningful share of the work when kernels are this short.',
    confidence: 'Low', limitations: INSTRUMENTED + ' Launch overhead itself is not measured by these counters.',
    next: 'Capture a timeline with a system-level profiler to measure the gaps between launches.',
  });
  return out;
}

/** Observations from the latest system-wide hardware sample. */
export function liveFindings(s?: Snapshot): Finding[] {
  if (!s) return [];
  const out: Finding[] = [];
  for (const g of s.gpus) {
    const used = g.vram_used.value, total = g.vram_total.value;
    if (used != null && total != null && total > 0 && used / total >= 0.9) out.push({
      id: 'vram', title: `${g.name}: GPU memory is at least 90% allocated`, kind: 'measured',
      measurements: [`${fmt(used / 1024 ** 3, 2)} GiB of ${fmt(total / 1024 ** 3, 2)} GiB allocated`], source: g.vram_used.source,
      method: 'Latest sample; allocated divided by total device memory.',
      explanation: 'Little headroom remains for a larger context or another model; further allocations may fall back to system memory.',
      confidence: 'Moderate', limitations: 'System-wide allocation across every application. Allocation is not model residency.',
      next: 'Compare the loaded model footprint and context size with the remaining memory.',
    });
    const power = g.power.value, limit = g.power_limit?.value;
    if (power != null && limit != null && limit > 0 && power / limit >= 0.95) out.push({
      id: 'power', title: `${g.name}: power draw is within 5% of its limit`, kind: 'measured',
      measurements: [`${fmt(power)} W of a ${fmt(limit)} W limit`], source: g.power.source,
      method: 'Latest sample; power divided by the reported management limit.',
      explanation: 'The device may be power constrained.', confidence: 'Low',
      limitations: 'No throttle-reason counter is read; a single sample does not prove throttling.',
      next: 'Watch clocks and temperature over time in Performance.',
    });
    const temp = g.temperature.value;
    if (temp != null && temp >= 85) out.push({
      id: 'thermal', title: `${g.name}: temperature is ${fmt(temp, 0)} °C`, kind: 'measured',
      measurements: [`${fmt(temp, 0)} °C`], source: g.temperature.source,
      method: 'Latest sample; flagged at or above a generic 85 °C threshold.',
      explanation: 'The device may reduce clocks to control temperature.', confidence: 'Low',
      limitations: 'The threshold is generic, not this device’s slowdown temperature, and no throttle state is read.',
      next: 'Compare core clock and throughput before and after the device warms up.',
    });
  }
  return out;
}

export interface ContextPoint { promptRepeat: number; trials: number; promptTokens: number | null; prefillSeconds: number | null; decodeRate: number | null; decodeMsPerToken: number | null; peakVramBytes: number | null }
const meanOf = (values: (number | null | undefined)[]) => statistics(values.map(v => v ?? null))?.mean ?? null;
/** Per prompt size, measured repetitions only. Peak GPU memory is system-wide. */
export function contextPoints(trials: Trial[]): ContextPoint[] {
  const measured = trials.filter(t => !t.warmup);
  return [...new Set(measured.map(t => t.promptRepeat))].sort((a, b) => a - b).map(promptRepeat => {
    const group = measured.filter(t => t.promptRepeat === promptRepeat);
    const vram = group.flatMap(t => t.hardware.map(h => h.gpus[0]?.vram_used.value)).filter((v): v is number => v != null);
    return {
      promptRepeat, trials: group.length,
      promptTokens: meanOf(group.map(t => t.result.prompt_tokens.value)),
      prefillSeconds: meanOf(group.map(t => t.result.prefill_duration.value)),
      decodeRate: meanOf(group.map(t => t.result.decode_rate.value)),
      decodeMsPerToken: meanOf(group.map(t => { const d = t.result.decode_duration.value, n = t.result.generated_tokens.value; return d != null && n ? d / n * 1000 : null; })),
      peakVramBytes: vram.length ? Math.max(...vram) : null,
    };
  });
}
export function contextFindings(trials: Trial[]): Finding[] {
  const points = contextPoints(trials).filter(p => p.promptTokens !== null && p.decodeRate !== null);
  if (points.length < 2) return [];
  const first = points[0], last = points[points.length - 1];
  if (!first.decodeRate || last.promptTokens! <= first.promptTokens!) return [];
  const change = (last.decodeRate! / first.decodeRate - 1) * 100;
  if (Math.abs(change) < 10) return [];
  return [{
    id: 'context', title: `Generation speed ${change < 0 ? 'fell' : 'rose'} ${fmt(Math.abs(change))}% as the prompt grew`, kind: 'measured',
    measurements: [`${fmt(first.decodeRate)} tok/s at about ${fmt(first.promptTokens!, 0)} prompt tokens (n=${first.trials})`, `${fmt(last.decodeRate!)} tok/s at about ${fmt(last.promptTokens!, 0)} prompt tokens (n=${last.trials})`],
    source: 'Backend-reported timings from this controlled experiment', method: 'Mean decode rate of measured repetitions at the smallest and largest prompt size; flagged at a change of 10% or more.',
    explanation: 'Each generated token attends over more cached context as the prompt grows.', confidence: 'Low',
    limitations: 'Total decode time is not attention time. Prompt caching, truncation and other workloads can also change the rate.',
    next: 'Repeat the context-length preset, and compare kernel durations from a profiler capture at two context sizes.',
  }];
}
/** Compares an estimated KV-cache size with measured free device memory. */
export function kvFinding(estimateBytes: number | null, s?: Snapshot): Finding[] {
  const free = s?.gpus[0]?.vram_available.value;
  if (estimateBytes === null || free == null || estimateBytes <= free) return [];
  return [{
    id: 'kv', title: 'Estimated KV cache exceeds free GPU memory', kind: 'estimated',
    measurements: [`Estimated KV cache ${fmt(estimateBytes / 1024 ** 3, 2)} GiB`, `Free GPU memory ${fmt(free / 1024 ** 3, 2)} GiB (measured, system-wide)`],
    source: 'KV-cache estimate from the entered architecture values, and the latest hardware sample', method: 'Estimate compared with currently free device memory.',
    explanation: 'A context this long may not fit on the GPU alongside what is already allocated.', confidence: 'Low',
    limitations: 'The estimate depends on every assumption listed with it, and free memory changes as models load and unload.',
    next: 'Run the context-length preset and watch GPU memory in Performance.',
  }];
}

export interface CompareRow { counter: string; unit: string; a: number; b: number; launchesA: number; launchesB: number; changePercent: number | null }
export interface Comparison { warnings: string[]; rows: CompareRow[]; onlyA: string[]; onlyB: string[] }
const text = (v: unknown) => v == null || v === '' || (typeof v === 'string' && /not recorded|not established|not reported/i.test(v)) ? 'not recorded' : typeof v === 'string' ? v : JSON.stringify(v);
/** Compares only counters present with the same normalized unit in both sessions. */
export function compareSessions(a: AnalysisSession, b: AnalysisSession): Comparison {
  const warnings: string[] = [];
  const check = (label: string, x: unknown, y: unknown) => { if (text(x) !== text(y)) warnings.push(`Different ${label}: ${text(x)} / ${text(y)}.`); else if (text(x) === 'not recorded') warnings.push(`${label[0].toUpperCase() + label.slice(1)} is not recorded for either session; equivalence is unverified.`); };
  check('GPU', a.gpu, b.gpu);
  check('driver', a.config.driver, b.config.driver);
  check('profiler version', a.profiler, b.profiler);
  check('model', a.model, b.model);
  check('workload', a.config.workload, b.config.workload);
  check('section set', a.config.set, b.config.set);
  check('replay mode', a.config.replayMode, b.config.replayMode);
  const all = /./;
  const ea = evidence(a.report?.kernels ?? [], all), eb = evidence(b.report?.kernels ?? [], all);
  const key = (e: Evidence) => e.counter + '\u0000' + e.unit;
  const mapB = new Map(eb.map(e => [key(e), e]));
  const keysA = new Set(ea.map(key));
  const rows = ea.filter(e => mapB.has(key(e))).map(e => {
    const other = mapB.get(key(e))!;
    const x = headline(e), y = headline(other);
    return { counter: e.counter, unit: e.unit, a: x, b: y, launchesA: e.launches, launchesB: other.launches, changePercent: x > 0 ? (y / x - 1) * 100 : null };
  });
  const onlyA = ea.filter(e => !mapB.has(key(e))).map(e => e.counter);
  const onlyB = eb.filter(e => !keysA.has(key(e))).map(e => e.counter);
  if (onlyA.length || onlyB.length) warnings.push(`Metric sets differ: ${onlyA.length} counter(s) only in the first session and ${onlyB.length} only in the second are not compared.`);
  if ((a.report?.kernels.length ?? 0) !== (b.report?.kernels.length ?? 0)) warnings.push(`Different number of collected launches: ${a.report?.kernels.length ?? 0} / ${b.report?.kernels.length ?? 0}. Summed counters are not directly comparable.`);
  return { warnings, rows, onlyA, onlyB };
}
