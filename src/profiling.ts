import { invoke, Channel } from '@tauri-apps/api/core';
import type { BenchmarkResult, Progress, Snapshot } from './types';
export interface Capability { name: string; status: string; detail: string; reference: string; path?: string | null; version?: string | null }
export interface Counter { original_name: string; original_unit: string; original_value?: string; unit: string; value: number | null; category: string; reason: string | null }
export interface Kernel { id: string; name: string; counters: Counter[] }
export interface ProfileReport { schema: number; kernels: Kernel[]; warnings: string[] }
export type SessionState = 'Idle' | 'Preparing' | 'Running' | 'Processing' | 'Completed' | 'Failed' | 'Cancelled';
export interface Trial { promptRepeat: number; warmup: boolean; result: BenchmarkResult; hardware: Snapshot[]; wallSeconds: number }
export interface AnalysisSession { id: string; at: string; kind: SessionKind; model: string; backend: string; gpu: string; profiler: string; state: SessionState; config: Record<string, unknown>; report?: ProfileReport; trials?: Trial[]; raw?: string; warnings: string[]; durationSeconds: number | null }
export type SessionKind = 'profile' | 'experiment' | 'llama-bench';
export const capabilities = (ncuPath?: string, llamaBenchPath?: string) => invoke<Capability[]>('profiler_capabilities', { ncuPath: ncuPath || null, llamaBenchPath: llamaBenchPath || null });
export interface BenchOptions { n_prompt: number; n_gen: number; repetitions: number; gpu_layers: number; threads: number | null; combined: boolean }
/** One llama-bench result record; field names are the tool's own. */
export interface BenchRecord { build_commit?: string; build_number?: number; backends?: string; gpu_info?: string; cpu_info?: string; model_filename?: string; model_type?: string; n_gpu_layers?: number; n_threads?: number; n_batch?: number; n_prompt: number; n_gen: number; avg_ns: number; stddev_ns?: number; avg_ts: number; stddev_ts?: number; samples_ts?: number[]; [key: string]: unknown }
export interface BenchRun { command: string[]; exit_status: number | null; timed_out: boolean; cancelled: boolean; seconds: number; stdout: string; stderr_tail: string; records: BenchRecord[]; parse_error: string | null }
export const runLlamaBench = (toolPath: string | undefined, model: string, options: BenchOptions) => invoke<BenchRun>('run_llama_bench', { toolPath: toolPath || null, model, options });
export interface CaptureOptions { set: 'basic' | 'full'; launch_count: number; launch_skip: number; replay_mode: 'kernel' | 'application'; timeout_seconds: number; kernel_filter: string | null; workload: BenchOptions }
export interface CaptureResult { started_at: string; command: string[]; export_command: string[] | null; exit_status: number | null; export_status: number | null; timed_out: boolean; cancelled: boolean; seconds: number; stderr_tail: string; stdout_tail: string; output_path: string | null; profiler_version: string | null; gpus: { name: string; architecture: string | null; driver: string | null }[]; model_file: string; report: ProfileReport | null; import_error: string | null; warnings: string[] }
export const runCapture = (ncuPath: string | undefined, llamaBenchPath: string | undefined, model: string, options: CaptureOptions) => invoke<CaptureResult>('run_ncu_capture', { ncuPath: ncuPath || null, llamaBenchPath: llamaBenchPath || null, model, options });
export const pickFile = (kind: 'ncu' | 'llama-bench' | 'gguf') => invoke<string | null>('pick_file', { kind });
export interface Architecture { architecture: string | null; layers: number | null; heads: number | null; kv_heads: number | null; embedding_length: number | null; key_length: number | null; context_length: number | null; source: string; notes: string[] }
export const modelArchitecture = (endpoint: string, model: string, provider: string) => invoke<Architecture>('model_architecture', { endpoint, model, provider });
export const exportJson = (value: unknown, name: string) => invoke<string | null>('export_benchmarks', { json: JSON.stringify(value, null, 2), name });
/** Names the attention layout the reported head counts describe. */
export function attentionKind(heads: number | null, kvHeads: number | null) {
  if (!heads || !kvHeads) return null;
  return kvHeads === heads ? 'Multi-head attention (MHA)' : kvHeads === 1 ? 'Multi-query attention (MQA)' : 'Grouped-query attention (GQA)';
}
/** The test a llama-bench record measured, from its own token counts. */
export function benchTest(r: BenchRecord) { return r.n_prompt > 0 && r.n_gen > 0 ? `Prompt + generation (pg ${r.n_prompt},${r.n_gen})` : r.n_prompt > 0 ? `Prompt processing (pp ${r.n_prompt})` : `Token generation (tg ${r.n_gen})`; }
export const importProfile = (csv: string) => invoke<ProfileReport>('import_profile', { csv });
export const analysisStore = (action: 'load' | 'save' | 'delete' | 'get', session?: AnalysisSession, id?: string) => invoke<AnalysisSession[]>('analysis_store', { action, session, id });
export async function trial(endpoint: string, model: string, prompt: string, provider: string, output_tokens: number, context_length: number | null, onStarted: () => void) {
  const onProgress = new Channel<Progress>();
  onProgress.onmessage = message => { if (message.kind === 'started') onStarted(); };
  return invoke<BenchmarkResult>('run_experiment_trial', { endpoint, model, prompt, provider, onProgress, options: { output_tokens, context_length } });
}
export const fixedMaterial = 'A local inference system processes a prompt before generating each output token. Compare computation, memory traffic, and the effect of increasing context. Use the supplied material and explain the tradeoffs. ';
export const presets = [
  { name: 'Short prompt / short generation', repeats: [1], output: 64 },
  { name: 'Short prompt / long generation', repeats: [1], output: 512 },
  { name: 'Long prompt / short generation', repeats: [64], output: 64 },
  { name: 'Long prompt / long generation', repeats: [64], output: 512 },
  { name: 'Context-length scaling', repeats: [1, 8, 32, 64], output: 64 },
];
export function statistics(values: (number | null)[]) {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const variance = v.length > 1 ? v.reduce((s, n) => s + (n - mean) ** 2, 0) / (v.length - 1) : null;
  return { count: v.length, min: v[0], max: v[v.length - 1], mean, median: (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2, variance, stddev: variance === null ? null : Math.sqrt(variance) };
}
export function kvBytes(layers: number, kvHeads: number, headDimension: number, context: number, bytesPerElement: number) {
  if (![layers, kvHeads, headDimension, context].every(n => Number.isSafeInteger(n) && n > 0) || ![0.5, 1, 2, 4].includes(bytesPerElement)) return null;
  const bytes = 2 * layers * kvHeads * headDimension * context * bytesPerElement;
  return Number.isSafeInteger(bytes) ? bytes : null;
}
export function aggregate(kernels: Kernel[]) {
  const groups = new Map<string, { name: string; calls: number; total: number | null; timedCalls: number }>();
  for (const k of kernels) {
    const g = groups.get(k.name) ?? { name: k.name, calls: 0, total: null, timedCalls: 0 };
    g.calls++;
    const duration = k.counters.find(c => c.original_name === 'gpu__time_duration.sum' && c.unit === 's')?.value;
    if (duration != null) { g.total = (g.total ?? 0) + duration; g.timedCalls++; }
    groups.set(k.name, g);
  }
  return [...groups.values()].map(g => ({ ...g, average: g.total === null ? null : g.total / g.timedCalls }));
}
