import { useEffect, useMemo, useRef, useState } from 'react';
import { desktop, cancelBenchmark } from '../services';
import { capabilities, importProfile, analysisStore, trial, presets, fixedMaterial, statistics, aggregate, kvBytes, modelArchitecture, attentionKind, exportJson, type AnalysisSession, type Architecture, type Capability, type SessionState, type Trial } from '../profiling';
import { attentionKernels, contextFindings, contextPoints, formatValue, headline, isRate, kvFinding, liveFindings, mathPaths, measuredPaths, memoryGroups, profileFindings, type Evidence } from '../analysis';
import type { OllamaStatus, Settings, Snapshot } from '../types';
import { formatMetric } from '../utils';
import { Chart } from './Chart';
import { CapturePanel } from './CapturePanel';
import { FindingList } from './FindingList';
import { SessionCompare } from './SessionCompare';
import { StatusPill } from './ToolStatus';
import { isEnabled } from '../flags';

export type Operation = 'experiment' | 'profile' | 'capture';
const number = (n: number | null | undefined, unit = '') => n == null ? 'Unavailable' : `${n.toLocaleString(undefined, { maximumFractionDigits: 4 })} ${unit}`;
const gib = (n: number | null | undefined) => n == null ? 'Unavailable' : `${(n / 1024 ** 3).toFixed(2)} GiB`;
const UNAVAILABLE = 'Unavailable — no supporting counter in this report';

function EvidenceRows({ label, note, rows }: { label: string; note: string; rows: Evidence[] }) {
  if (!rows.length) return <tr><td>{label}<small>{note}</small></td><td>{UNAVAILABLE}</td><td>—</td></tr>;
  return <>{rows.map((e, i) => <tr key={e.counter + e.unit}><td>{i === 0 && <>{label}<small>{note}</small></>}</td><td>{formatValue(headline(e), e.unit)}<small>{isRate(e.unit) ? `mean per launch · max ${formatValue(e.max, e.unit)}` : 'sum'} · {e.launches} launch{e.launches === 1 ? '' : 'es'}</small></td><td><code>{e.counter}</code></td></tr>)}</>;
}

export function ProfilingWorkspace({ mode, model, settings, sample, status, busy, onBusy, view, onViewChange, onOpenSettings }: { mode: 'profile' | 'experiment'; model: string; settings: Settings; sample?: Snapshot; status?: OllamaStatus; busy: boolean; onBusy: (busy: boolean, operation?: Operation) => void; view?: string; onViewChange?: (view: string) => void; onOpenSettings?: () => void }) {
  const [localTab, setLocalTab] = useState('Dashboard');
  const tab = view ?? localTab;
  const setTab = onViewChange ?? setLocalTab;
  const [caps, setCaps] = useState<Capability[]>([]);
  const [sessions, setSessions] = useState<AnalysisSession[]>([]);
  const [selected, setSelected] = useState<AnalysisSession>();
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [compared, setCompared] = useState<AnalysisSession[]>([]);
  const [state, setState] = useState<SessionState>('Idle');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [preset, setPreset] = useState(0);
  const [warmups, setWarmups] = useState(1);
  const [repetitions, setRepetitions] = useState(3);
  const [context, setContext] = useState(8192);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<'total' | 'name' | 'calls'>('total');
  const [ascending, setAscending] = useState(false);
  const [detail, setDetail] = useState('');
  const [architecture, setArchitecture] = useState([32, 8, 128, 8192, 2]);
  const [detected, setDetected] = useState<Architecture>();
  const cancelled = useRef(false);
  const active = useRef(false);
  const samples = useRef<Snapshot[]>([]);
  const currentSample = useRef(sample);
  currentSample.current = sample;
  useEffect(() => { if (active.current && sample && samples.current.length < 600) samples.current.push(sample); }, [sample]);
  useEffect(() => {
    if (desktop && mode === 'profile') void capabilities(settings.ncuPath, settings.llamaBenchPath).then(setCaps).catch(e => setError(String(e)));
  }, [mode, settings.ncuPath, settings.llamaBenchPath]);
  // History lists summaries only; a report's counters are loaded when it is opened.
  useEffect(() => { if (desktop && (tab === 'History' || tab === 'Dashboard')) void analysisStore('load').then(setSessions).catch(e => setError(String(e))); }, [tab]);
  // The workspace stays mounted across navigation; cancellation stops admission between trials.
  const report = selected?.report;
  const kernels = useMemo(() => report?.kernels ?? [], [report]);
  const groups = useMemo(() => aggregate(kernels).filter(k => k.name.toLowerCase().includes(filter.toLowerCase())).sort((a, b) => (sort === 'name' ? a.name.localeCompare(b.name) : sort === 'calls' ? a.calls - b.calls : (a.total ?? -1) - (b.total ?? -1)) * (ascending ? 1 : -1)), [kernels, filter, sort, ascending]);
  const pathsByKernel = useMemo(() => new Map(groups.slice(0, 200).map(g => [g.name, measuredPaths(kernels.filter(k => k.name === g.name))])), [groups, kernels]);
  const math = useMemo(() => mathPaths(kernels), [kernels]);
  const memory = useMemo(() => memoryGroups(kernels), [kernels]);
  const attention = useMemo(() => attentionKernels(kernels), [kernels]);
  const measured = useMemo(() => selected?.trials?.filter(t => !t.warmup) ?? [], [selected]);
  const points = useMemo(() => contextPoints(selected?.trials ?? []), [selected]);
  const estimate = kvBytes(...architecture as [number, number, number, number, number]);
  const kvCurve = useMemo(() => { const values: [number, number | null][] = []; for (let c = 1024; c <= architecture[3]; c *= 2) { const b = kvBytes(architecture[0], architecture[1], architecture[2], c, architecture[4]); values.push([c, b === null ? null : b / 1024 ** 3]); } return values; }, [architecture]);

  async function save(session: AnalysisSession) {
    setSelected(session);
    try { setSessions(await analysisStore('save', session)); }
    catch (e) { setError(`Result retained in this view; persistence failed: ${String(e)}`); }
  }
  async function loadFile(file?: File) {
    if (!file || active.current || busy) return;
    if (!file.name.toLowerCase().endsWith('.csv') || file.size > 8 * 1024 ** 2) { setError('Choose a Nsight Compute CSV up to 8 MiB. Binary .ncu-rep files must first be exported using ncu.'); return; }
    active.current = true; onBusy(true, 'profile'); cancelled.current = false; setError(''); setState('Preparing');
    try {
      const text = await file.text();
      if (cancelled.current) { setState('Cancelled'); return; }
      setState('Processing');
      const imported = await importProfile(text);
      if (cancelled.current) { setState('Cancelled'); return; }
      // An imported CSV carries no capture metadata, so nothing is attributed to the model selected in this app.
      await save({ id: crypto.randomUUID(), at: new Date().toISOString(), kind: 'profile', model: '', backend: 'Not recorded in CSV', gpu: 'Not recorded in CSV', profiler: 'Nsight Compute — version not recorded in CSV', state: 'Completed', config: { source: 'Imported CSV: ' + file.name, modelAttribution: 'Not established: the CSV does not identify the profiled model', requestedMetrics: 'Unavailable: original capture configuration not supplied' }, report: imported, warnings: imported.warnings, durationSeconds: null });
      setState('Completed');
    } catch (e) { setError(String(e)); setState('Failed'); }
    finally { active.current = false; onBusy(false); }
  }
  async function run() {
    if (active.current || busy || !model) return;
    if (![warmups, repetitions, context].every(Number.isInteger) || warmups < 0 || warmups > 5 || repetitions < 2 || repetitions > 10 || context < 256 || context > 131072) { setError('Use 0–5 warmups, 2–10 repetitions, and context 256–131072.'); return; }
    active.current = true; onBusy(true, 'experiment'); cancelled.current = false; setError(''); setState('Preparing');
    const trials: Trial[] = [];
    const started = performance.now();
    let terminal: SessionState = 'Completed';
    const warnings = ['Seed 42 and temperature 0 requested; backend determinism is not guaranteed. Prompt-cache state may affect prefill; Ollama cache behavior is not controlled.', 'Prompt sizes are fixed text repetitions, not token counts. Effective context, truncation, batch size, GPU offload, quantization and tokenizer/sampling timing boundaries are not independently verified.', 'Hardware samples are system-wide, bounded to 600 per trial. They are not process-attributed. Warmups are retained and excluded from summary statistics.'];
    try {
      for (const repeat of presets[preset].repeats) {
        for (let i = 0; i < warmups + repetitions; i++) {
          if (cancelled.current) { terminal = 'Cancelled'; break; }
          setState('Running'); samples.current = [];
          const begin = performance.now();
          const result = await trial(settings.endpoint, model, fixedMaterial.repeat(repeat), settings.provider || 'ollama', presets[preset].output, settings.provider === 'llamacpp' ? null : context, () => { if (cancelled.current) void cancelBenchmark().catch(e => setError(String(e))); });
          trials.push({ promptRepeat: repeat, warmup: i < warmups, result: { ...result, output: '' }, hardware: samples.current.slice(), wallSeconds: (performance.now() - begin) / 1000 });
        }
        if (cancelled.current) { terminal = 'Cancelled'; break; }
      }
    } catch (e) { terminal = cancelled.current ? 'Cancelled' : 'Failed'; warnings.push(String(e)); setError(String(e)); }
    if (cancelled.current) terminal = 'Cancelled';
    try {
      setState('Processing');
      await save({ id: crypto.randomUUID(), at: new Date().toISOString(), kind: 'experiment', model, backend: settings.provider || 'ollama', gpu: currentSample.current?.gpus.map(g => g.name).join(', ') || 'Unavailable', profiler: 'Unprofiled server API', state: terminal, config: { preset: presets[preset].name, promptRepeats: presets[preset].repeats, fixedMaterial, requestedOutputTokens: presets[preset].output, requestedContext: settings.provider === 'llamacpp' ? null : context, warmups, repetitions, samplingIntervalMs: settings.interval, batchSize: null, gpuOffload: null, quantization: null, seed: 42, temperature: 0 }, trials, warnings, durationSeconds: (performance.now() - started) / 1000 });
      setState(terminal);
    } finally { active.current = false; onBusy(false); }
  }
  async function cancel() { cancelled.current = true; if (mode === 'experiment') { try { await cancelBenchmark(); } catch (e) { setError(String(e)); } } }
  async function detect() {
    setError('');
    try {
      const a = await modelArchitecture(settings.endpoint, model, settings.provider || 'ollama');
      setDetected(a);
      const headDimension = a.key_length ?? (a.embedding_length && a.heads ? a.embedding_length / a.heads : null);
      setArchitecture(current => [a.layers ?? current[0], a.kv_heads ?? current[1], headDimension && Number.isInteger(headDimension) ? headDimension : current[2], current[3], current[4]]);
    } catch (e) { setError('Could not read model architecture: ' + String(e)); }
  }
  async function toggleCompare(id: string) {
    const next = compareIds.includes(id) ? compareIds.filter(x => x !== id) : [...compareIds, id].slice(-2);
    setCompareIds(next); setCompared([]);
    if (next.length !== 2) return;
    try { setCompared(await Promise.all(next.map(async x => (await analysisStore('get', undefined, x))[0]))); }
    catch (e) { setError(String(e)); }
  }
  const tabs = mode === 'profile' ? ['Dashboard', 'Kernel Analysis', 'Memory Analysis', 'History'] : ['Dashboard', 'Attention Analysis', 'History'];
  const mine = sessions.filter(s => s.kind === mode);
  const gpu = sample?.gpus[0];
  const kind = attentionKind(detected?.heads ?? null, detected?.kv_heads ?? null);

  return <div className="profiling-workspace">
    {view === undefined && <div className="profiling-tabs" role="group" aria-label="Analysis views">{tabs.map(t => <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{t}</button>)}</div>}
    {state !== 'Idle' && <div role="status" className="inline-help">{state}{active.current && <button onClick={() => void cancel()}>Cancel {mode === 'profile' ? 'import' : 'experiment'}</button>}</div>}
    {error && <div role="alert" className="notice error">{error}</div>}

    {tab === 'Dashboard' && mode === 'experiment' && <section className="panel"><h2>Benchmark Experiments</h2><p>Selected model: {model || 'Select an installed model on the Models page'} · {sample?.gpus.map(g => g.name).join(', ') || 'GPU unavailable'}</p>
      <div className="profiling-form">
        <label>Workload preset<select value={preset} disabled={busy} onChange={e => setPreset(Number(e.target.value))}>{presets.map((p, i) => <option key={p.name} value={i}>{p.name}</option>)}</select></label>
        <label>Warmup iterations<input type="number" min={0} max={5} value={warmups} disabled={busy} onChange={e => setWarmups(Number(e.target.value))}/></label>
        <label>Measured repetitions<input type="number" min={2} max={10} value={repetitions} disabled={busy} onChange={e => setRepetitions(Number(e.target.value))}/></label>
        <label>Requested context (Ollama only)<input type="number" min={256} max={131072} value={context} disabled={busy || settings.provider === 'llamacpp'} onChange={e => setContext(Number(e.target.value))}/></label>
        <p>Output cap: {presets[preset].output} tokens · Sampling: {settings.interval} ms. Quantization, batch size and GPU offload use backend configuration and are unverified here. llama.cpp context is a server-startup setting.</p>
        <button disabled={!desktop || busy || !model} onClick={() => void run()}>Run experiment</button>
      </div>
    </section>}

    {tab === 'Dashboard' && mode === 'profile' && <>
      {isEnabled('performance_findings') && <section className="panel"><h2>What limits performance</h2><p>Findings appear only when measurements support them. Each one lists its evidence, confidence and limits.</p>
        <h3 className="subheading">From the selected profiler report</h3>
        <FindingList findings={report ? profileFindings(report) : []} empty={report ? 'Insufficient profiling evidence: this report has no counter that supports a finding. A capture with the full section set collects more.' : 'Insufficient profiling evidence: no profiler report is selected. Capture or import one below.'}/>
        <h3 className="subheading">From live hardware monitoring</h3>
        <FindingList findings={liveFindings(sample)} empty={sample ? 'No memory, power or thermal pressure in the latest sample.' : 'Waiting for a hardware sample from the desktop app.'}/>
      </section>}
      {isEnabled('profiler_capture') && <CapturePanel settings={settings} caps={caps} busy={busy} onBusy={b => onBusy(b, 'capture')} onComplete={save} onOpenSettings={onOpenSettings}/>}
      {isEnabled('profiler_csv_import') && <section className="panel"><h2>Import a report</h2><p>Open a long-form Nsight Compute raw CSV exported with <code>ncu --import capture.ncu-rep --page raw --csv --print-units base</code>. A CSV does not record the model, GPU or profiler version, so those stay unrecorded.</p><label>Profiler report (.csv)<input type="file" accept=".csv" disabled={!desktop || busy} onChange={e => { void loadFile(e.target.files?.[0]); e.target.value = ''; }}/></label></section>}
      <details><summary>Profiler availability and requirements</summary>{!desktop && <p>Unavailable in browser preview. Open the desktop app to discover local tools.</p>}<div className="table-scroll"><table className="run-table text-table"><thead><tr><th>Capability</th><th>Status</th><th>Detail</th></tr></thead><tbody>{caps.map(c => <tr key={c.name}><td><a href={c.reference} target="_blank" rel="noreferrer">{c.name}</a>{c.version && <small>{c.version}</small>}</td><td><StatusPill status={c.status}/></td><td>{c.detail}{c.path && <small><code>{c.path}</code></small>}</td></tr>)}</tbody></table></div></details>
    </>}

    {tab === 'Kernel Analysis' && report && <>
      <section className="panel"><h2>Mathematical execution</h2><p>Classified from profiler counters only. A kernel name, model name or quantization label is never used as evidence. The basic section set collects few instruction counters; capture with the full set for more.</p>
        <div className="table-scroll"><table className="run-table text-table"><thead><tr><th>Derived classification</th><th>Measured value</th><th>Source counter</th></tr></thead><tbody>{math.map(p => <EvidenceRows key={p.id} label={p.label} note={p.note} rows={p.evidence}/>)}</tbody></table></div>
      </section>
      <section className="panel"><h2>Kernel launches · {kernels.length} collected</h2>
        <div className="profiling-form"><label>Filter kernel names<input value={filter} onChange={e => setFilter(e.target.value)}/></label><label>Sort<select value={sort} onChange={e => setSort(e.target.value as typeof sort)}><option value="total">Collected total duration</option><option value="name">Kernel name</option><option value="calls">Calls</option></select></label><label>Order<button onClick={() => setAscending(v => !v)}>{ascending ? 'Ascending' : 'Descending'}</button></label></div>
        <div className="table-scroll"><table className="run-table text-table"><thead><tr><th>Kernel name</th><th>Calls</th><th>Total collected time</th><th>Average collected time</th><th>Instruction evidence</th></tr></thead><tbody>{groups.slice(0, 200).map(k => <tr key={k.name}><td><button className="link-button" onClick={() => setDetail(k.name)}>{k.name}</button></td><td>{k.calls}</td><td>{formatValue(k.total, 's')}<small>{k.timedCalls}/{k.calls} timed</small></td><td>{formatValue(k.average, 's')}</td><td>{pathsByKernel.get(k.name)?.join(' · ') || 'No instruction counters'}</td></tr>)}</tbody></table></div>
        <p className="hint">Showing at most 200 names. Durations cover available counters only; missing launches are not zero.</p>
        {detail && <><h3>{detail}</h3>{kernels.filter(k => k.name === detail).slice(0, 10).map(k => <details key={k.id}><summary>Launch {k.id} · {k.counters.length} raw counters</summary>{k.counters.map(c => <p key={c.original_name}><code>{c.original_name}</code>: {number(c.value, c.unit)} · original {c.original_value ?? ''} {c.original_unit} · {c.reason || 'Nsight Compute counter'}</p>)}</details>)}</>}
      </section>
      <section className="panel"><h2>Attention-related kernels</h2><p>Measured duration of kernels whose own name identifies attention or softmax. Attention performed inside kernels with other names is not included, so this is not total attention cost.</p>
        {attention.length ? <div className="table-scroll"><table className="run-table text-table"><thead><tr><th>Kernel name</th><th>Calls</th><th>Total collected time</th></tr></thead><tbody>{attention.map(k => <tr key={k.name}><td>{k.name}</td><td>{k.calls}</td><td>{formatValue(k.total, 's')}</td></tr>)}</tbody></table></div> : <p className="empty-inline">Unavailable: no kernel name in this report identifies attention, so attention time is not measured.</p>}
      </section>
    </>}

    {tab === 'Memory Analysis' && <>
      {!report && <p className="notice">No profiler report is selected, so measured device memory traffic is not shown. Capture or import one in Overview. Live driver counters below are a different kind of measurement.</p>}
      {report && <section className="panel"><h2>Device memory traffic · measured by the profiler</h2><p>Aggregate device traffic for the collected launches. It includes weights, activations, KV-cache operations and temporary buffers, and cannot be attributed to model-weight reads.</p>
        <div className="table-scroll"><table className="run-table text-table"><thead><tr><th>Measurement</th><th>Value</th><th>Source counter</th></tr></thead><tbody>{memory.map(g => <EvidenceRows key={g.id} label={g.label} note={g.scope} rows={g.evidence}/>)}</tbody></table></div>
      </section>}
      <section className="panel"><h2>Live device counters · not profiler data</h2><p>System-wide driver counters from the latest hardware sample. Each measures something different from device memory throughput.</p>
        {gpu ? <dl className="technical-list">
          <div><dt>Memory-controller utilization</dt><dd>{formatMetric(gpu.memory_controller ?? { value: null, unit: '%', classification: 'unavailable', source: '', reason: null })}<small>Share of time the memory controller was busy. A percentage, not bytes per second.</small></dd></div>
          <div><dt>PCIe transmit / receive</dt><dd>{gpu.pcie_tx?.value != null ? formatMetric(gpu.pcie_tx) : 'Unavailable'} / {gpu.pcie_rx?.value != null ? formatMetric(gpu.pcie_rx) : 'Unavailable'}<small>Host-to-device link traffic. Not GPU memory bandwidth, and not attributed to a process or copy operation.</small></dd></div>
          <div><dt>GPU memory allocated</dt><dd>{formatMetric(gpu.vram_used)} of {formatMetric(gpu.vram_total)}<small>Allocation across every application. Not traffic, and not model residency.</small></dd></div>
        </dl> : <p className="empty-inline">{sample?.gpu_status || 'Waiting for a hardware sample from the desktop app.'}</p>}
      </section>
      <section className="panel"><h2>Model residency · reported by the backend</h2>
        {status?.connected && status.loaded.length ? <dl className="technical-list">{status.loaded.map(m => <div key={m.name}><dt>{m.name}</dt><dd>{gib(m.size_vram)} on GPU of {gib(m.size)} loaded<small>Reported by the inference backend. Residency is where the model is held, not how much memory traffic it causes.</small></dd></div>)}</dl> : <p className="empty-inline">{!status ? 'Residency is shown in the desktop app.' : !status.connected ? 'Unavailable while the AI service is disconnected.' : 'No model is loaded.'}</p>}
      </section>
      <section className="panel"><h2>Not available</h2><dl className="technical-list">
        <div><dt>Theoretical peak memory bandwidth</dt><dd>Unavailable<small>Not reported by the driver or the profiler. It is not derived from the memory clock.</small></dd></div>
        <div><dt>Model-weight read traffic</dt><dd>Unavailable<small>Neither backend identifies which device reads are weights, so aggregate traffic is not relabelled.</small></dd></div>
        <div><dt>Host/device copy attribution</dt><dd>Unavailable<small>PCIe counters are device-wide and are not attributed to individual copies.</small></dd></div>
      </dl></section>
    </>}

    {tab === 'Attention Analysis' && <>
      <div className="notice">Context scaling uses backend-reported timings, which can reflect caching or truncation. Total prefill and decode time are not attention time: measured attention-kernel time appears under Kernels when a profiler report is selected.</div>
      {measured.length > 0 ? <>
        <div className="chart-grid">
          <Chart title="Prompt-processing latency by reported prompt tokens" unit="s" numeric series={[{ name: 'Measured repetitions', color: '#2563eb', values: measured.filter(t => t.result.prompt_tokens.value !== null).map(t => [t.result.prompt_tokens.value!, t.result.prefill_duration.value]) }]}/>
          <Chart title="Generation throughput by reported prompt tokens" unit="tok/s" numeric series={[{ name: 'Measured repetitions', color: '#2563eb', values: measured.filter(t => t.result.prompt_tokens.value !== null).map(t => [t.result.prompt_tokens.value!, t.result.decode_rate.value]) }]}/>
          <Chart title="Decode latency per token by reported prompt tokens" unit="ms" numeric series={[{ name: 'Mean of measured repetitions', color: '#2563eb', values: points.filter(p => p.promptTokens !== null).map(p => [p.promptTokens!, p.decodeMsPerToken]) }]}/>
          <Chart title="Peak GPU memory allocated during trials (system-wide)" unit="GiB" numeric series={[{ name: 'Peak across hardware samples', color: '#2563eb', values: points.filter(p => p.promptTokens !== null).map(p => [p.promptTokens!, p.peakVramBytes === null ? null : p.peakVramBytes / 1024 ** 3]) }]}/>
        </div>
        {isEnabled('performance_findings') && <section className="panel"><h2>Context-length effect</h2><FindingList findings={contextFindings(selected?.trials ?? [])} empty="Insufficient evidence: generation speed changed by less than 10% across prompt sizes, or fewer than two prompt sizes were measured."/></section>}
      </> : <div className="empty-inline"><p>No context-scaling measurements selected. Run an experiment or select a saved experiment in History.</p><button onClick={() => setTab('Dashboard')}>Set up an experiment</button></div>}
      <section className="panel"><div className="panel-heading"><h2>KV-cache estimate</h2><button disabled={!desktop || !model} onClick={() => void detect()}>Read architecture from backend</button></div>
        {detected && <p>Reported by {detected.source}: {detected.architecture ?? 'architecture not reported'} · {detected.layers ?? 'unreported'} layers · {detected.heads ?? 'unreported'} attention heads · {detected.kv_heads ?? 'unreported'} KV heads · embedding {detected.embedding_length ?? 'unreported'} · key length {detected.key_length ?? 'unreported'} · trained context {detected.context_length ?? 'unreported'}{kind ? ` · ${kind}` : ''}. {detected.notes.join(' ')} Unreported values keep what is entered below.</p>}
        <div className="profiling-form">
          {['Layers', 'KV heads (MHA/GQA/MQA)', 'Head dimension', 'Context tokens'].map((label, i) => <label key={label}>{label}<input type="number" min={1} step={1} value={architecture[i]} onChange={e => setArchitecture(a => a.map((n, j) => i === j ? Number(e.target.value) : n))}/></label>)}
          <label>KV-cache precision (assumed)<select value={architecture[4]} onChange={e => setArchitecture(a => a.map((n, j) => j === 4 ? Number(e.target.value) : n))}><option value={4}>32-bit float · 4 bytes</option><option value={2}>16-bit float · 2 bytes (llama.cpp default)</option><option value={1}>8-bit quantized · 1 byte</option><option value={0.5}>4-bit quantized · 0.5 byte</option></select></label>
        </div>
        <p><strong>{number(estimate === null ? null : estimate / 1024 ** 3, 'GiB')}</strong> · Estimated, not measured: 2 × layers × KV heads × head dimension × context × bytes/element. Uniform K/V dimensions, one sequence, all layers cached. Excludes allocator overhead, quantization scales, padding, sliding windows and hybrid layers. {detected ? 'Layer and head values come from backend metadata where reported; precision and context are assumptions.' : 'Defaults are illustrative assumptions, not detected model metadata.'}</p>
        {kvCurve.length > 1 && <Chart title="Estimated KV-cache size by context length (estimate, not measured)" unit="GiB" numeric series={[{ name: 'Estimated', color: '#7c3aed', values: kvCurve }]}/>}
        <FindingList findings={kvFinding(estimate, sample)} empty={sample?.gpus.length ? 'The estimate fits in the GPU memory that is currently free.' : 'Free GPU memory is not available to compare with the estimate.'}/>
      </section>
    </>}

    {tab === 'History' && <section className="panel"><h2>{mode === 'profile' ? 'Profiler sessions' : 'Saved experiments'}</h2><p>Up to 200 sessions; explicit deletion. Export before deleting. Opening a session never reruns inference.{mode === 'profile' && isEnabled('session_compare') && ' Tick two sessions to compare them.'}</p>
      {!mine.length && <div className="empty-inline"><p>{mode === 'profile' ? 'No profiling records yet. Capture or import a Nsight Compute report to inspect kernel and memory measurements.' : 'No experiments saved yet. Run a controlled experiment to compare repeated measurements.'}</p><button onClick={() => setTab('Dashboard')}>{mode === 'profile' ? 'Capture or import a report' : 'Set up an experiment'}</button></div>}
      {mine.map(s => <div className="profiling-history" key={s.id}>
        {mode === 'profile' && isEnabled('session_compare') && <label className="checkbox compare-check"><input type="checkbox" checked={compareIds.includes(s.id)} disabled={busy} onChange={() => void toggleCompare(s.id)}/>Compare</label>}
        <div className="history-summary"><strong>{new Date(s.at).toLocaleString()} · {s.model || 'Model not established'}</strong><small>{s.state} · {String(s.config.source ?? s.config.preset ?? s.backend)} · {s.gpu}</small></div>
        <div className="actions"><button disabled={busy} onClick={() => void analysisStore('get', undefined, s.id).then(rows => { setSelected(rows[0]); setTab('Dashboard'); }).catch(e => setError(String(e)))}>Open</button><button disabled={busy} onClick={() => void analysisStore('delete', undefined, s.id).then(next => { setSessions(next); setCompareIds(ids => ids.filter(x => x !== s.id)); setCompared([]); if (selected?.id === s.id) setSelected(undefined); }).catch(e => setError(String(e)))}>Delete session</button></div>
      </div>)}
    </section>}
    {isEnabled('session_compare') && tab === 'History' && compared.length === 2 && <SessionCompare a={compared[0]} b={compared[1]}/>}

    {selected && <section className="panel"><div className="panel-heading"><h2>Selected {selected.kind} · {selected.state}</h2>{isEnabled('history_export') && <button disabled={!desktop} onClick={() => void exportJson(selected, selected.kind === 'profile' ? 'profiling-session.json' : 'experiment-session.json').then(path => setMessage(path ? 'Export saved to ' + path : 'Export cancelled')).catch(e => setError(String(e)))}>Export selected report JSON</button>}</div>
      <p>{selected.model || 'Model not established'} · {selected.backend} · {selected.gpu} · {selected.profiler} · Duration: {number(selected.durationSeconds, 's')}{report ? ` · ${kernels.length} kernel launches` : ''}</p>
      {message && <p role="status">{message}</p>}
      <details><summary>Measurement limitations and session details</summary>{selected.warnings.map((w, i) => <p key={i}>{w}</p>)}<pre>{JSON.stringify(selected.config, null, 2)}</pre></details>
      {measured.length > 0 && <><h3>Throughput statistics by fixed prompt size · warmups excluded</h3><div className="table-scroll"><table className="run-table"><thead><tr><th>Prompt size</th><th>Measurement</th><th>Repetitions</th><th>Min</th><th>Max</th><th>Mean</th><th>Median</th><th>Sample SD</th></tr></thead><tbody>{[...new Set(measured.map(t => t.promptRepeat))].flatMap(repeat => (['prefill_rate', 'decode_rate'] as const).map(key => { const s = statistics(measured.filter(t => t.promptRepeat === repeat).map(t => t.result[key].value)); return <tr key={repeat + key}><td>{repeat} text repetition{repeat === 1 ? '' : 's'}</td><td>{key === 'prefill_rate' ? 'Prompt processing (tok/s)' : 'Generation (tok/s)'}</td>{s ? <><td>n={s.count}</td><td>{number(s.min)}</td><td>{number(s.max)}</td><td>{number(s.mean)}</td><td>{number(s.median)}</td><td>{number(s.stddev)}</td></> : <td colSpan={6}>Unavailable</td>}</tr>; }))}</tbody></table></div><details><summary>Raw trials (including warmups)</summary><div className="table-scroll"><table className="run-table"><thead><tr><th>Prompt size</th><th>Warmup</th><th>Reported tokens</th><th>Prefill</th><th>Decode</th><th>Wall time</th><th>Samples</th></tr></thead><tbody>{selected.trials?.map((t, i) => <tr key={i}><td>{t.promptRepeat}</td><td>{String(t.warmup)}</td><td>{number(t.result.prompt_tokens.value)}</td><td>{number(t.result.prefill_rate.value, 'tok/s')}</td><td>{number(t.result.decode_rate.value, 'tok/s')}</td><td>{number(t.wallSeconds, 's')}</td><td>{t.hardware.length}</td></tr>)}</tbody></table></div></details></>}
    </section>}
    {!report && tab === 'Kernel Analysis' && <div className="empty-inline"><p>No report selected. Capture or import a profiler report to see kernels and mathematical execution; synthetic measurements are never displayed.</p><button onClick={() => setTab('Dashboard')}>Capture or import a report</button></div>}
  </div>;
}
