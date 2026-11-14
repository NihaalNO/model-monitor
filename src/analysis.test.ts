import { describe, expect, it } from 'vitest';
import { attentionKernels, compareSessions, formatValue, contextFindings, contextPoints, evidence, kvFinding, liveFindings, mathPaths, measuredPaths, memoryGroups, profileFindings } from './analysis';
import { attentionKind, benchTest, type AnalysisSession, type Counter, type Kernel, type Trial } from './profiling';
import type { Metric, Snapshot } from './types';

// Synthetic fixtures for automated tests only; never shown in production views.
const counter = (original_name: string, value: number | null, unit = 'inst', category = 'computation'): Counter => ({ original_name, original_unit: unit, unit, value, category, reason: value === null ? 'Counter unavailable in imported report' : null });
const kernel = (id: string, name: string, counters: Counter[]): Kernel => ({ id, name, counters });
const metric = (value: number | null, unit = '%'): Metric => ({ value, unit, classification: value === null ? 'unavailable' : 'measured', source: 'Synthetic test fixture', reason: null });

describe('mathematical execution classification', () => {
  const kernels = [
    kernel('1', 'mul_mat_q4_K', [counter('smsp__sass_thread_inst_executed_ops_fadd_pred_on.sum', 10), counter('sm__inst_executed_pipe_tensor.sum', 5), counter('sm__inst_executed_pipe_tensor_op_hmma.sum', 5), counter('sm__inst_executed_pipe_alu.sum', null)]),
    kernel('2', 'mul_mat_q4_K', [counter('smsp__sass_thread_inst_executed_ops_fadd_pred_on.sum', 6), counter('smsp__sass_thread_inst_executed_ops_hmul_pred_on.sum', 0)]),
  ];
  it('derives each pathway from named counters and records the evidence', () => {
    const paths = Object.fromEntries(mathPaths(kernels).map(p => [p.id, p]));
    expect(paths.fp32.evidence).toEqual([{ counter: 'smsp__sass_thread_inst_executed_ops_fadd_pred_on.sum', unit: 'inst', launches: 2, total: 16, mean: 8, max: 10 }]);
    expect(paths.tensor.evidence.map(e => e.counter).sort()).toEqual(['sm__inst_executed_pipe_tensor.sum', 'sm__inst_executed_pipe_tensor_op_hmma.sum']);
    expect(paths.matmul.evidence[0].total).toBe(5);
  });
  it('keeps missing counters unavailable instead of zero', () => {
    const paths = Object.fromEntries(mathPaths(kernels).map(p => [p.id, p]));
    // The ALU counter was present but unavailable; it must not become a zero-valued measurement.
    expect(paths.int.evidence).toEqual([]);
    expect(paths.convert.evidence).toEqual([]);
    // A measured zero is retained as a measurement, but is not listed as activity.
    expect(paths.fp16.evidence[0].total).toBe(0);
    expect(measuredPaths(kernels)).not.toContain('FP16');
    expect(measuredPaths(kernels)).toEqual(expect.arrayContaining(['FP32', 'Tensor-core']));
  });
  it('never classifies from kernel or model names', () => {
    const named = [kernel('1', 'tensor_core_fp16_gemm_int8_dequantize_Q4_K_M', [counter('gpu__time_duration.sum', 1, 's', 'duration')])];
    expect(measuredPaths(named)).toEqual([]);
    expect(mathPaths(named).filter(p => p.id !== 'duration').every(p => p.evidence.length === 0)).toBe(true);
  });
});

describe('memory traffic', () => {
  const kernels = [kernel('1', 'k', [counter('dram__bytes_read.sum', 1000, 'bytes', 'device_memory'), counter('dram__bytes_read.sum.per_second', 5e9, 'B/s', 'device_memory'), counter('lts__t_sector_hit_rate.pct', 80, '%', 'l2_cache'), counter('lts__t_sectors.sum', 40, 'sector', 'l2_cache')]), kernel('2', 'k', [counter('dram__bytes_read.sum', 500, 'bytes', 'device_memory'), counter('dram__bytes_read.sum.per_second', 1e9, 'B/s', 'device_memory'), counter('dram__bytes_write.sum', null, 'bytes', 'device_memory')])];
  it('separates bytes, rates, peak percentage and cache counters with their units', () => {
    const groups = Object.fromEntries(memoryGroups(kernels).map(g => [g.id, g]));
    expect(groups['dram-bytes'].evidence).toEqual([expect.objectContaining({ counter: 'dram__bytes_read.sum', unit: 'bytes', total: 1500 })]);
    expect(groups['dram-rate'].evidence[0]).toMatchObject({ unit: 'B/s', mean: 3e9, max: 5e9 });
    expect(groups['l2-hit'].evidence[0]).toMatchObject({ unit: '%', mean: 80, launches: 1 });
    expect(groups['l2-activity'].evidence.map(e => e.counter)).toEqual(['lts__t_sectors.sum']);
    expect(groups['dram-peak'].evidence).toEqual([]);
    expect(memoryGroups([kernel('1', 'k', [counter('gpu__dram_throughput.avg.pct_of_peak_sustained_elapsed', 70, '%')])]).find(g => g.id === 'dram-peak')?.evidence[0].mean).toBe(70);
    expect(groups.stalls.evidence).toEqual([]);
  });
  it('does not merge counters that share a name but not a unit', () => {
    const mixed = [kernel('1', 'k', [counter('x', 1, 'bytes')]), kernel('2', 'k', [counter('x', 2, 'sector')])];
    expect(evidence(mixed, /x/)).toHaveLength(2);
  });
});

describe('evidence-based findings', () => {
  it('reports nothing without supporting counters', () => {
    expect(profileFindings({ schema: 1, kernels: [kernel('1', 'k', [counter('gpu__time_duration.sum', 1, 's')])], warnings: [] })).toEqual([]);
  });
  it('explains each finding with measurements, source, method, confidence, limits and next step', () => {
    const report = { schema: 1, warnings: [], kernels: [kernel('1', 'k', [counter('sm__warps_active.avg.pct_of_peak_sustained_active', 20, '%'), counter('lts__t_sector_hit_rate.pct', 30, '%'), counter('gpu__dram_throughput.avg.pct_of_peak_sustained_elapsed', 90, '%'), counter('sm__throughput.avg.pct_of_peak_sustained_elapsed', 40, '%')])] };
    const found = profileFindings(report);
    expect(found.map(f => f.id).sort()).toEqual(['bandwidth', 'cache', 'occupancy']);
    for (const f of found) {
      expect(f.measurements.length).toBeGreaterThan(0);
      for (const field of [f.source, f.method, f.explanation, f.limitations, f.next]) expect(field.length).toBeGreaterThan(10);
      expect(f.confidence).toBe('Low');
      expect(f.limitations).toMatch(/instrumentation/);
      expect(f.explanation).toMatch(/may /);
    }
  });
  it('flags launch overhead only with enough timed launches', () => {
    const short = (n: number) => ({ schema: 1, warnings: [], kernels: Array.from({ length: n }, (_, i) => kernel(String(i), 'k', [counter('gpu__time_duration.sum', 5e-6, 's', 'duration')])) });
    expect(profileFindings(short(99))).toEqual([]);
    expect(profileFindings(short(100)).map(f => f.id)).toEqual(['launch']);
  });
  const snapshot = (used: number, temperature: number | null): Snapshot => ({ timestamp_ms: 1, os: '', arch: '', cpu_name: '', logical_cpus: 1, cpu: metric(99), ram_used: metric(1, 'bytes'), ram_available: metric(1, 'bytes'), ram_total: metric(2, 'bytes'), gpus: [{ name: 'Test GPU', vendor: 'NVIDIA', utilization: metric(100), vram_used: metric(used, 'bytes'), vram_total: metric(8 * 1024 ** 3, 'bytes'), vram_available: metric(8 * 1024 ** 3 - used, 'bytes'), temperature: metric(temperature, '°C'), power: metric(50, 'W'), power_limit: metric(51, 'W'), core_clock: metric(1, 'MHz') }], gpu_status: null, adapters: [], adapter_status: null });
  it('does not treat utilization alone as a bottleneck', () => {
    expect(liveFindings(snapshot(1024 ** 3, 50)).map(f => f.id)).toEqual(['power']);
    expect(liveFindings(snapshot(7.5 * 1024 ** 3, 90)).map(f => f.id)).toEqual(['vram', 'power', 'thermal']);
    expect(liveFindings(undefined)).toEqual([]);
  });
  it('labels KV-cache pressure as an estimate against measured free memory', () => {
    expect(kvFinding(1024 ** 3, snapshot(1024 ** 3, 50))).toEqual([]);
    expect(kvFinding(null, snapshot(1024 ** 3, 50))).toEqual([]);
    const pressure = kvFinding(8 * 1024 ** 3, snapshot(1024 ** 3, 50));
    expect(pressure[0]).toMatchObject({ id: 'kv', kind: 'estimated', confidence: 'Low' });
  });
});

describe('context-length analysis', () => {
  const result = (promptTokens: number, decodeRate: number, generated = 64) => ({ model: 'm', prompt_tokens: metric(promptTokens, 'tokens'), generated_tokens: metric(generated, 'tokens'), decode_rate: metric(decodeRate, 'tok/s'), prefill_rate: metric(100, 'tok/s'), prefill_duration: metric(promptTokens / 100, 's'), decode_duration: metric(generated / decodeRate, 's'), total_duration: metric(1, 's'), load_duration: metric(0, 's') });
  const trial = (promptRepeat: number, tokens: number, rate: number, warmup = false): Trial => ({ promptRepeat, warmup, result: result(tokens, rate), hardware: [], wallSeconds: 1 });
  it('summarizes measured repetitions per prompt size and excludes warmups', () => {
    const points = contextPoints([trial(1, 40, 1, true), trial(1, 40, 20), trial(1, 40, 30), trial(64, 2500, 10)]);
    expect(points.map(p => [p.promptRepeat, p.trials, p.decodeRate])).toEqual([[1, 2, 25], [64, 1, 10]]);
    expect(points[1].decodeMsPerToken).toBeCloseTo(100);
    expect(points[0].peakVramBytes).toBeNull();
  });
  it('reports a context effect only for a measured change across sizes', () => {
    expect(contextFindings([trial(1, 40, 20), trial(1, 40, 20)])).toEqual([]);
    expect(contextFindings([trial(1, 40, 20), trial(64, 2500, 19)])).toEqual([]);
    const found = contextFindings([trial(1, 40, 20), trial(64, 2500, 10)]);
    expect(found[0].title).toMatch(/fell 50%/);
    expect(found[0].limitations).toMatch(/not attention time/);
  });
  it('finds attention kernels by their own name only and names the head layout', () => {
    const kernels = [kernel('1', 'flash_attn_ext_f16', [counter('gpu__time_duration.sum', 2, 's', 'duration')]), kernel('2', 'mul_mat_q', [counter('gpu__time_duration.sum', 9, 's', 'duration')])];
    expect(attentionKernels(kernels).map(k => [k.name, k.total])).toEqual([['flash_attn_ext_f16', 2]]);
    expect(attentionKind(32, 32)).toMatch(/MHA/);
    expect(attentionKind(32, 8)).toMatch(/GQA/);
    expect(attentionKind(32, 1)).toMatch(/MQA/);
    expect(attentionKind(null, 8)).toBeNull();
  });
});

describe('profiling-session comparison', () => {
  const session = (id: string, patch: Partial<AnalysisSession>, counters: Counter[]): AnalysisSession => ({ id, at: '2026-11-15T00:00:00Z', kind: 'profile', model: 'm.gguf', backend: 'llama-bench', gpu: 'GPU A', profiler: 'ncu 2026.4', state: 'Completed', config: { driver: '621.14', set: 'full', replayMode: 'kernel', workload: { n_prompt: 64 } }, report: { schema: 1, warnings: [], kernels: [kernel('1', 'k', counters)] }, warnings: [], durationSeconds: 1, ...patch });
  it('compares only counters present in both with the same unit', () => {
    const a = session('a', {}, [counter('dram__bytes_read.sum', 100, 'bytes'), counter('only_a', 1)]);
    const b = session('b', {}, [counter('dram__bytes_read.sum', 150, 'bytes'), counter('only_b', 1), counter('only_a', 1, 'cycle')]);
    const c = compareSessions(a, b);
    expect(c.rows).toEqual([{ counter: 'dram__bytes_read.sum', unit: 'bytes', a: 100, b: 150, launchesA: 1, launchesB: 1, changePercent: 50 }]);
    expect(c.onlyA).toEqual(['only_a']);
    expect(c.onlyB.sort()).toEqual(['only_a', 'only_b']);
    expect(c.warnings.some(w => w.startsWith('Metric sets differ'))).toBe(true);
  });
  it('warns when GPU, driver, profiler, model or workload differ or are unrecorded', () => {
    const a = session('a', {}, [counter('x', 1)]);
    expect(compareSessions(a, session('b', {}, [counter('x', 1)])).warnings).toEqual([]);
    const b = session('b', { gpu: 'GPU B', model: '', profiler: 'ncu 2025.1', config: { set: 'basic', replayMode: 'kernel' } }, [counter('x', 1)]);
    const warnings = compareSessions(a, b).warnings.join(' ');
    for (const expected of ['Different GPU', 'Different driver', 'Different profiler version', 'Different model', 'Different workload', 'Different section set']) expect(warnings).toContain(expected);
    const imported = session('c', { config: {}, gpu: 'Not recorded in CSV' }, [counter('x', 1)]);
    expect(compareSessions(imported, imported).warnings.join(' ')).toContain('GPU is not recorded');
    expect(compareSessions(imported, session('d', { config: {} }, [counter('x', 1)])).warnings.join(' ')).toContain('not recorded for either session');
  });
});

it('scales units for display without changing unavailable values', () => {
  expect(formatValue(null, 's')).toBe('Unavailable');
  expect(formatValue(0.0000225, 's')).toBe('22.5 µs');
  expect(formatValue(0.0125, 's')).toBe('12.5 ms');
  expect(formatValue(4 * 1024 ** 2, 'bytes')).toBe('4 MiB');
  expect(formatValue(3 * 1024 ** 3, 'B/s')).toBe('3 GiB/s');
  expect(formatValue(43.4, '%')).toBe('43.4 %');
});
it('names llama-bench tests from the record token counts', () => {
  expect(benchTest({ n_prompt: 512, n_gen: 0, avg_ns: 1, avg_ts: 1 })).toMatch(/Prompt processing \(pp 512\)/);
  expect(benchTest({ n_prompt: 0, n_gen: 128, avg_ns: 1, avg_ts: 1 })).toMatch(/Token generation \(tg 128\)/);
  expect(benchTest({ n_prompt: 512, n_gen: 128, avg_ns: 1, avg_ts: 1 })).toMatch(/pg 512,128/);
});
