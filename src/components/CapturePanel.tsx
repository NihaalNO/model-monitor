import { useState } from 'react';
import { desktop, cancelBenchmark } from '../services';
import { pickFile, runCapture, type AnalysisSession, type Capability, type CaptureOptions, type SessionState } from '../profiling';
import type { Settings } from '../types';
import { ToolStatus, usable } from './ToolStatus';

const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

/** Explicit, user-started Nsight Compute capture of an app-launched llama-bench workload. */
export function CapturePanel({ settings, caps, busy, onBusy, onComplete, onOpenSettings }: { settings: Settings; caps: Capability[]; busy: boolean; onBusy: (busy: boolean) => void; onComplete: (session: AnalysisSession) => Promise<void>; onOpenSettings?: () => void }) {
  const [model, setModel] = useState('');
  const [options, setOptions] = useState<CaptureOptions>({ set: 'basic', launch_count: 100, launch_skip: 0, replay_mode: 'kernel', timeout_seconds: 600, kernel_filter: null, workload: { n_prompt: 64, n_gen: 16, repetitions: 1, gpu_layers: -1, threads: null, combined: false } });
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState('');
  const ncu = caps.find(c => c.name === 'Nsight Compute CLI');
  const bench = caps.find(c => c.name === 'llama-bench');
  const ready = usable(ncu) && usable(bench);
  const number = (key: 'launch_count' | 'launch_skip' | 'timeout_seconds', value: string) => setOptions(o => ({ ...o, [key]: Number(value) }));
  const workload = (key: 'n_prompt' | 'n_gen' | 'gpu_layers', value: string) => setOptions(o => ({ ...o, workload: { ...o.workload, [key]: Number(value) } }));

  async function choose() {
    try { const path = await pickFile('gguf'); if (path) { setModel(path); setError(''); } }
    catch (e) { setError(String(e)); }
  }
  async function start() {
    if (busy || running || !model) return;
    setRunning(true); setCancelling(false); setError(''); onBusy(true);
    try {
      const result = await runCapture(settings.ncuPath, settings.llamaBenchPath, model, options);
      const state: SessionState = result.cancelled ? 'Cancelled' : result.report && result.exit_status === 0 ? 'Completed' : 'Failed';
      if (!result.report) setError(result.import_error || 'The capture produced no importable report.');
      await onComplete({
        id: crypto.randomUUID(), at: result.started_at, kind: 'profile', model: result.model_file,
        backend: 'llama-bench launched by Nsight Compute',
        gpu: result.gpus.map(g => g.name + (g.architecture ? ` (${g.architecture})` : '')).join(', ') || 'Not reported',
        profiler: result.profiler_version || 'Nsight Compute — version not reported', state,
        config: {
          source: 'Live capture', modelAttribution: 'Established: the profiler launched llama-bench with this model file',
          driver: result.gpus[0]?.driver ?? null, workload: options.workload, set: options.set, replayMode: options.replay_mode,
          launchCount: options.launch_count, launchSkip: options.launch_skip, kernelFilter: options.kernel_filter, instrumentation: true,
          command: result.command, exportCommand: result.export_command, exitStatus: result.exit_status, exportStatus: result.export_status,
          timedOut: result.timed_out, outputPath: result.output_path, importError: result.import_error, profilerMessages: result.stderr_tail || result.stdout_tail,
        },
        report: result.report ?? undefined, warnings: [...result.warnings, ...(result.report?.warnings ?? [])], durationSeconds: result.seconds,
      });
    } catch (e) { setError(String(e)); }
    finally { setRunning(false); setCancelling(false); onBusy(false); }
  }
  async function cancel() {
    setCancelling(true);
    try { await cancelBenchmark(); } catch (e) { setError(String(e)); setCancelling(false); }
  }

  return <section className="panel" aria-label="Capture with Nsight Compute">
    <h2>Capture with Nsight Compute</h2>
    <p>Profiles a short <code>llama-bench</code> run that this app starts with a model file you choose. Existing processes are never attached to, and privileges are never elevated.</p>
    <div className="tool-lines"><ToolStatus name="Nsight Compute CLI" capability={ncu}/><ToolStatus name="llama-bench (workload)" capability={bench}/></div>
    {!desktop ? <p className="empty-inline">Live capture needs the desktop app.</p> : !ready ? <div className="empty-inline">
      <p>Live capture needs both tools. {[!usable(ncu) && `Nsight Compute CLI: ${ncu?.status.toLowerCase() ?? 'not checked yet'}`, !usable(bench) && `llama-bench: ${bench?.status.toLowerCase() ?? 'not checked yet'}`].filter(Boolean).join(' · ')}. If a tool is installed outside PATH, set its location. Nothing is installed automatically.</p>
      <p>You can still import a report captured elsewhere using the section below.</p>
      {onOpenSettings && <button onClick={onOpenSettings}>Set tool locations</button>}
    </div> : <>
      <div className="notice">Instrumentation and kernel replay change timing and cache behavior. Use a capture to see what the GPU executes, not to measure normal generation speed.</div>
      <div className="file-row"><button disabled={busy} onClick={() => void choose()}>Choose model file…</button><span>{model ? fileName(model) : 'No GGUF model file chosen'}</span></div>
      <div className="profiling-form">
        <label>Section set<select value={options.set} disabled={busy} onChange={e => setOptions(o => ({ ...o, set: e.target.value as CaptureOptions['set'] }))}><option value="basic">basic — faster, fewer counters</option><option value="full">full — instruction, memory and cache counters</option></select></label>
        <label>Kernel launches to collect<input type="number" min={1} max={2000} value={options.launch_count} disabled={busy} onChange={e => number('launch_count', e.target.value)}/></label>
        <label>Launches to skip first<input type="number" min={0} max={1000000} value={options.launch_skip} disabled={busy} onChange={e => number('launch_skip', e.target.value)}/></label>
        <label>Replay mode<select value={options.replay_mode} disabled={busy} onChange={e => setOptions(o => ({ ...o, replay_mode: e.target.value as CaptureOptions['replay_mode'] }))}><option value="kernel">kernel</option><option value="application">application</option></select></label>
        <label>Time limit (seconds)<input type="number" min={30} max={3600} value={options.timeout_seconds} disabled={busy} onChange={e => number('timeout_seconds', e.target.value)}/></label>
        <label>Kernel name filter (optional)<input value={options.kernel_filter ?? ''} maxLength={128} disabled={busy} placeholder="All kernels" onChange={e => setOptions(o => ({ ...o, kernel_filter: e.target.value || null }))}/></label>
        <label>Workload prompt tokens<input type="number" min={0} max={16384} value={options.workload.n_prompt} disabled={busy} onChange={e => workload('n_prompt', e.target.value)}/></label>
        <label>Workload generated tokens<input type="number" min={0} max={4096} value={options.workload.n_gen} disabled={busy} onChange={e => workload('n_gen', e.target.value)}/></label>
        <label>GPU layers (-1 = all)<input type="number" min={-1} max={999} value={options.workload.gpu_layers} disabled={busy} onChange={e => workload('gpu_layers', e.target.value)}/></label>
      </div>
      <div className="actions"><button className="primary" disabled={busy || !model} onClick={() => void start()}>Start capture</button>{running && <button disabled={cancelling} onClick={() => void cancel()}>{cancelling ? 'Cancelling…' : 'Cancel capture'}</button>}</div>
      {running && <p role="status" className="benchmark-status">Capture running. Cancelling stops the profiler and the workload it started.</p>}
    </>}
    {error && <div role="alert" className="notice error">{error}</div>}
  </section>;
}
