import { useEffect, useState } from 'react';
import { desktop, cancelBenchmark } from '../services';
import { analysisStore, benchTest, capabilities, exportJson, pickFile, runLlamaBench, type AnalysisSession, type BenchOptions, type BenchRecord, type Capability, type SessionState } from '../profiling';
import type { Settings } from '../types';
import { ToolStatus, usable } from './ToolStatus';
import { isEnabled } from '../flags';

const fileName = (path: string) => path.split(/[\\/]/).pop() || path;
const rate = (n?: number) => n == null ? 'Not reported' : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
const records = (s: AnalysisSession) => (Array.isArray(s.config.records) ? s.config.records : []) as BenchRecord[];
const TIMING = 'llama-bench times llama_decode on synthetic tokens. Its README states that tokenization and sampling are excluded, so these rates are not comparable with Ollama or llama.cpp server API benchmarks.';

/** Direct llama-bench runs, kept separate from server API benchmarks. */
export function LlamaBenchPanel({ settings, view, busy, onBusy, onNavigate, onOpenSettings }: { settings: Settings; view: 'run' | 'history'; busy: boolean; onBusy: (busy: boolean) => void; onNavigate: (view: 'run' | 'history') => void; onOpenSettings: () => void }) {
  const [caps, setCaps] = useState<Capability[]>([]);
  const [sessions, setSessions] = useState<AnalysisSession[]>([]);
  const [selected, setSelected] = useState<AnalysisSession>();
  const [model, setModel] = useState('');
  const [options, setOptions] = useState<BenchOptions>({ n_prompt: 512, n_gen: 128, repetitions: 5, gpu_layers: -1, threads: null, combined: false });
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const bench = caps.find(c => c.name === 'llama-bench');
  useEffect(() => {
    if (!desktop) return;
    void capabilities(settings.ncuPath, settings.llamaBenchPath).then(setCaps).catch(e => setError(String(e)));
  }, [settings.ncuPath, settings.llamaBenchPath]);
  useEffect(() => { if (desktop) void analysisStore('load').then(setSessions).catch(e => setError(String(e))); }, [view]);
  const set = (key: 'n_prompt' | 'n_gen' | 'repetitions' | 'gpu_layers', value: string) => setOptions(o => ({ ...o, [key]: Number(value) }));

  async function choose() {
    try { const path = await pickFile('gguf'); if (path) { setModel(path); setError(''); } }
    catch (e) { setError(String(e)); }
  }
  async function start() {
    if (busy || running || !model) return;
    setRunning(true); setCancelling(false); setError(''); setMessage(''); onBusy(true);
    try {
      const run = await runLlamaBench(settings.llamaBenchPath, model, options);
      const state: SessionState = run.cancelled ? 'Cancelled' : run.records.length ? 'Completed' : 'Failed';
      const failure = run.timed_out ? 'llama-bench exceeded the 30-minute limit and was stopped.' : run.parse_error || (run.exit_status !== 0 && !run.cancelled ? `llama-bench exited with status ${run.exit_status ?? 'unknown'}: ${run.stderr_tail || 'no error output'}` : '');
      if (failure) setError(failure);
      const session: AnalysisSession = {
        id: crypto.randomUUID(), at: new Date().toISOString(), kind: 'llama-bench', model: fileName(model), backend: 'llama-bench',
        gpu: run.records[0]?.gpu_info || 'Not reported', profiler: 'Unprofiled llama-bench', state,
        config: { options, command: run.command, exitStatus: run.exit_status, timedOut: run.timed_out, records: run.records, parseError: run.parse_error, errorOutput: run.stderr_tail, timing: TIMING },
        raw: run.stdout, warnings: [TIMING], durationSeconds: run.seconds,
      };
      setSelected(session);
      try { setSessions(await analysisStore('save', session)); }
      catch (e) { setError(`Result retained in this view; saving failed: ${String(e)}`); }
    } catch (e) { setError(String(e)); }
    finally { setRunning(false); setCancelling(false); onBusy(false); }
  }
  async function cancel() {
    setCancelling(true);
    try { await cancelBenchmark(); } catch (e) { setError(String(e)); setCancelling(false); }
  }
  const saved = sessions.filter(s => s.kind === 'llama-bench');
  const best = (s: AnalysisSession, test: 'pp' | 'tg') => records(s).find(r => test === 'pp' ? r.n_prompt > 0 && r.n_gen === 0 : r.n_gen > 0 && r.n_prompt === 0)?.avg_ts;
  const context = (s: AnalysisSession) => [records(s)[0]?.build_commit, records(s)[0]?.backends, records(s)[0]?.n_gpu_layers, s.model].join('|');
  const mixed = new Set(saved.filter(s => records(s).length).map(context)).size > 1;

  return <div className="profiling-workspace">
    {error && <div role="alert" className="notice error">{error}</div>}
    {view === 'run' && <section className="panel">
      <h2>llama-bench</h2>
      <p>Runs the llama.cpp benchmark tool directly on a GGUF model file, without the model server.</p>
      <div className="tool-lines"><ToolStatus name="llama-bench" capability={bench}/></div>
      {!desktop ? <p className="empty-inline">llama-bench needs the desktop app.</p> : !usable(bench) ? <div className="empty-inline">
        <p>{bench?.detail || 'Checking for llama-bench…'}</p>
        <p>llama-bench ships with llama.cpp builds. Quick Benchmark and Advanced Experiments work without it.</p>
        <button onClick={onOpenSettings}>Set tool location</button>
      </div> : <>
        <div className="notice">{TIMING}</div>
        <div className="file-row"><button disabled={busy} onClick={() => void choose()}>Choose model file…</button><span>{model ? fileName(model) : 'No GGUF model file chosen'}</span></div>
        <div className="profiling-form">
          <label>Prompt tokens (pp test, 0 = skip)<input type="number" min={0} max={16384} value={options.n_prompt} disabled={busy} onChange={e => set('n_prompt', e.target.value)}/></label>
          <label>Generated tokens (tg test, 0 = skip)<input type="number" min={0} max={4096} value={options.n_gen} disabled={busy} onChange={e => set('n_gen', e.target.value)}/></label>
          <label>Repetitions<input type="number" min={1} max={20} value={options.repetitions} disabled={busy} onChange={e => set('repetitions', e.target.value)}/></label>
          <label>GPU layers (-1 = all)<input type="number" min={-1} max={999} value={options.gpu_layers} disabled={busy} onChange={e => set('gpu_layers', e.target.value)}/></label>
          <label>Threads (blank = tool default)<input type="number" min={1} max={256} value={options.threads ?? ''} disabled={busy} onChange={e => setOptions(o => ({ ...o, threads: e.target.value ? Number(e.target.value) : null }))}/></label>
          <label className="checkbox"><input type="checkbox" checked={options.combined} disabled={busy} onChange={e => setOptions(o => ({ ...o, combined: e.target.checked }))}/>Also run the combined prompt + generation test</label>
        </div>
        <div className="actions"><button className="primary" disabled={busy || !model} onClick={() => void start()}>Run llama-bench</button>{running && <button disabled={cancelling} onClick={() => void cancel()}>{cancelling ? 'Cancelling…' : 'Cancel run'}</button>}</div>
        {running && <p role="status" className="benchmark-status">llama-bench is running. It prints results only when every test has finished.</p>}
      </>}
    </section>}
    {view === 'history' && <section className="panel">
      <div className="panel-heading"><h2>llama-bench runs <span className="count">{saved.length}</span></h2></div>
      <p className="hint">Kept separately from server API benchmarks. {mixed ? 'These runs differ in model file, build, backend or GPU layers: compare only rows where those match.' : 'Compare rows only when model file, build, backend and GPU layers match.'}</p>
      {!saved.length ? <div className="empty-inline"><p>No llama-bench runs saved yet.</p><button onClick={() => onNavigate('run')}>Set up a llama-bench run</button></div> : <div className="table-scroll"><table className="run-table"><thead><tr><th>Time</th><th>Model file</th><th>Build</th><th>Backend</th><th>GPU layers</th><th>Prompt processing tok/s</th><th>Generation tok/s</th><th>State</th><th>Actions</th></tr></thead><tbody>{saved.map(s => { const r = records(s)[0]; return <tr key={s.id}><td>{new Date(s.at).toLocaleString()}</td><td>{s.model}</td><td>{r?.build_commit ?? 'Not reported'}</td><td>{r?.backends ?? 'Not reported'}</td><td>{r?.n_gpu_layers ?? 'Not reported'}</td><td>{rate(best(s, 'pp'))}</td><td>{rate(best(s, 'tg'))}</td><td>{s.state}</td><td><div className="actions"><button disabled={busy} onClick={() => void analysisStore('get', undefined, s.id).then(rows => { setSelected(rows[0]); }).catch(e => setError(String(e)))}>Open</button><button disabled={busy} onClick={() => void analysisStore('delete', undefined, s.id).then(next => { setSessions(next); if (selected?.id === s.id) setSelected(undefined); }).catch(e => setError(String(e)))}>Delete</button></div></td></tr>; })}</tbody></table></div>}
    </section>}
    {selected && <section className="panel">
      <div className="panel-heading"><h2>llama-bench result · {selected.state}</h2>{isEnabled('history_export') && <button disabled={!desktop} onClick={() => void exportJson(selected, 'llama-bench-run.json').then(path => setMessage(path ? 'Export saved to ' + path : 'Export cancelled')).catch(e => setError(String(e)))}>Export JSON</button>}</div>
      <p>{selected.model} · {records(selected)[0]?.model_type ?? 'model type not reported'} · build {records(selected)[0]?.build_commit ?? 'not reported'} · {records(selected)[0]?.backends ?? 'backend not reported'} · {selected.gpu} · {new Date(selected.at).toLocaleString()}</p>
      {message && <p role="status">{message}</p>}
      {records(selected).length ? <div className="table-scroll"><table className="run-table"><thead><tr><th>Test</th><th>Tool-reported measurement</th><th>Average tok/s</th><th>Std. dev. tok/s</th><th>Average time</th><th>Repetitions</th></tr></thead><tbody>{records(selected).map((r, i) => <tr key={i}><td>{benchTest(r)}</td><td>Measured by llama-bench</td><td>{rate(r.avg_ts)}</td><td>{rate(r.stddev_ts)}</td><td>{rate(r.avg_ns / 1e6)} ms</td><td>{r.samples_ts?.length ?? 'Not reported'}</td></tr>)}</tbody></table></div> : <p className="empty-inline">This run produced no benchmark records, so no rates are shown.</p>}
      <details><summary>Command, options and raw output</summary><p>{selected.warnings[0]}</p><pre>{(selected.config.command as string[] | undefined)?.join(' ')}</pre>{selected.raw ? <pre>{selected.raw}</pre> : <p>Raw output is loaded when a saved run is opened.</p>}</details>
    </section>}
  </div>;
}
