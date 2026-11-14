import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../services', () => ({ desktop: true, cancelBenchmark: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../profiling', async original => ({ ...await original<typeof import('../profiling')>(), capabilities: vi.fn(), analysisStore: vi.fn().mockResolvedValue([]), pickFile: vi.fn(), runLlamaBench: vi.fn(), runCapture: vi.fn(), importProfile: vi.fn(), exportJson: vi.fn() }));
vi.mock('./Chart', () => ({ Chart: () => <div>Chart</div> }));
import { analysisStore, capabilities, pickFile, runCapture, runLlamaBench, type AnalysisSession, type BenchRun, type Capability, type CaptureResult } from '../profiling';
import { cancelBenchmark } from '../services';
import { LlamaBenchPanel } from './LlamaBenchPanel';
import { ProfilingWorkspace } from './ProfilingWorkspace';

// Synthetic fixtures for automated tests only.
const settings = { endpoint: 'http://127.0.0.1:11434', interval: 1000, history: 120, charts: true };
const cap = (name: string, status: string, extra: Partial<Capability> = {}): Capability => ({ name, status, detail: `${name} detail`, reference: 'https://example.invalid', ...extra });
const missing = [cap('Nsight Compute CLI', 'Not detected'), cap('llama-bench', 'Not detected')];
const present = [cap('Nsight Compute CLI', 'Supported', { path: 'C:/tools/ncu.exe', version: 'NVIDIA (R) Nsight Compute Command Line Profiler 2026.4' }), cap('llama-bench', 'Supported', { path: 'C:/tools/llama-bench.exe' })];
const record = { build_commit: 'abc1234', backends: 'CUDA', gpu_info: 'Test GPU', n_gpu_layers: -1, n_prompt: 512, n_gen: 0, avg_ns: 70000000, avg_ts: 7263.6, stddev_ts: 90.9, samples_ts: [1, 2, 3] };
const benchRun = (patch: Partial<BenchRun> = {}): BenchRun => ({ command: ['llama-bench.exe', '-m', 'C:/m.gguf'], exit_status: 0, timed_out: false, cancelled: false, seconds: 3, stdout: JSON.stringify(record), stderr_tail: '', records: [record], parse_error: null, ...patch });
const bench = (onBusy = vi.fn()) => render(<LlamaBenchPanel settings={settings} view="run" busy={false} onBusy={onBusy} onNavigate={() => {}} onOpenSettings={() => {}}/>);
beforeEach(() => { vi.clearAllMocks(); vi.mocked(analysisStore).mockResolvedValue([]); });
afterEach(cleanup);

describe('llama-bench', () => {
  it('explains a missing binary and offers no run control', async () => {
    vi.mocked(capabilities).mockResolvedValue(missing);
    bench();
    await waitFor(() => expect(screen.getByText('llama-bench detail')).toBeTruthy());
    expect(screen.queryByText('Run llama-bench')).toBeNull();
    expect(screen.getByText('Set tool location')).toBeTruthy();
  });
  it('runs a chosen model, shows only tool-reported rates and saves the raw output separately labelled', async () => {
    vi.mocked(capabilities).mockResolvedValue(present);
    vi.mocked(pickFile).mockResolvedValue('C:/models/m.gguf');
    vi.mocked(runLlamaBench).mockResolvedValue(benchRun());
    const onBusy = vi.fn();
    bench(onBusy);
    await waitFor(() => expect(screen.getByText('Run llama-bench')).toBeTruthy());
    expect((screen.getByText('Run llama-bench') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('Choose model file…'));
    await waitFor(() => expect(screen.getByText('m.gguf')).toBeTruthy());
    fireEvent.click(screen.getByText('Run llama-bench'));
    await waitFor(() => expect(screen.getByText('llama-bench result · Completed')).toBeTruthy());
    expect(runLlamaBench).toHaveBeenCalledWith(undefined, 'C:/models/m.gguf', expect.objectContaining({ n_prompt: 512, n_gen: 128, repetitions: 5 }));
    expect(screen.getByText('Prompt processing (pp 512)')).toBeTruthy();
    expect(screen.getByText('7,263.6')).toBeTruthy();
    const saved = vi.mocked(analysisStore).mock.calls.find(c => c[0] === 'save')?.[1] as AnalysisSession;
    expect(saved.kind).toBe('llama-bench');
    expect(saved.raw).toContain('abc1234');
    expect(saved.warnings[0]).toMatch(/tokenization and sampling are excluded/);
    expect(onBusy.mock.calls.map(c => c[0])).toEqual([true, false]);
  });
  it('shows no rates when the tool fails', async () => {
    vi.mocked(capabilities).mockResolvedValue(present);
    vi.mocked(pickFile).mockResolvedValue('C:/models/m.gguf');
    vi.mocked(runLlamaBench).mockResolvedValue(benchRun({ exit_status: 1, records: [], stdout: '', stderr_tail: 'error: unknown option' }));
    bench();
    await waitFor(() => expect(screen.getByText('Choose model file…')).toBeTruthy());
    fireEvent.click(screen.getByText('Choose model file…'));
    await waitFor(() => expect(screen.getByText('m.gguf')).toBeTruthy());
    fireEvent.click(screen.getByText('Run llama-bench'));
    await waitFor(() => expect(screen.getByText('llama-bench result · Failed')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(/exited with status 1: error: unknown option/);
    expect(screen.getByText(/produced no benchmark records/)).toBeTruthy();
  });
  it('cancels through the shared operation slot', async () => {
    vi.mocked(capabilities).mockResolvedValue(present);
    vi.mocked(pickFile).mockResolvedValue('C:/models/m.gguf');
    let finish: (r: BenchRun) => void = () => {};
    vi.mocked(runLlamaBench).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    bench();
    await waitFor(() => expect(screen.getByText('Choose model file…')).toBeTruthy());
    fireEvent.click(screen.getByText('Choose model file…'));
    await waitFor(() => expect(screen.getByText('m.gguf')).toBeTruthy());
    fireEvent.click(screen.getByText('Run llama-bench'));
    await waitFor(() => expect(screen.getByText('Cancel run')).toBeTruthy());
    fireEvent.click(screen.getByText('Cancel run'));
    expect(cancelBenchmark).toHaveBeenCalled();
    finish(benchRun({ cancelled: true, exit_status: null, records: [], stdout: '' }));
    await waitFor(() => expect(screen.getByText('llama-bench result · Cancelled')).toBeTruthy());
  });
});

describe('Nsight Compute capture', () => {
  const workspace = (onBusy = vi.fn()) => render(<ProfilingWorkspace mode="profile" model="selected-server-model" settings={settings} busy={false} onBusy={onBusy}/>);
  const capture = (patch: Partial<CaptureResult> = {}): CaptureResult => ({ started_at: '2026-11-15T00:00:00Z', command: ['ncu.exe', '--set', 'basic'], export_command: ['ncu.exe', '--import'], exit_status: 0, export_status: 0, timed_out: false, cancelled: false, seconds: 12, stderr_tail: '', stdout_tail: '', output_path: 'C:/data/capture.ncu-rep', profiler_version: 'Nsight Compute 2026.4', gpus: [{ name: 'Test GPU', architecture: 'Ampere', driver: '621.14' }], model_file: 'm.gguf', report: { schema: 1, kernels: [{ id: '1', name: 'k', counters: [] }], warnings: ['Imported warning'] }, import_error: null, warnings: ['Instrumented capture'], ...patch });
  it('keeps the import fallback and explains why capture is unavailable', async () => {
    vi.mocked(capabilities).mockResolvedValue(missing);
    workspace();
    await waitFor(() => expect(screen.getByText(/Live capture needs both tools/)).toBeTruthy());
    expect(screen.queryByText('Start capture')).toBeNull();
    expect((screen.getByLabelText('Profiler report (.csv)') as HTMLInputElement).disabled).toBe(false);
    expect(screen.getAllByText(/Insufficient profiling evidence/).length).toBeGreaterThan(0);
  });
  it('attributes a capture to the launched model file, not the selected server model', async () => {
    vi.mocked(capabilities).mockResolvedValue(present);
    vi.mocked(pickFile).mockResolvedValue('C:/models/m.gguf');
    vi.mocked(runCapture).mockResolvedValue(capture());
    const onBusy = vi.fn();
    workspace(onBusy);
    await waitFor(() => expect(screen.getByText('Start capture')).toBeTruthy());
    expect(screen.getByText(/Instrumentation and kernel replay change timing/)).toBeTruthy();
    fireEvent.click(screen.getByText('Choose model file…'));
    await waitFor(() => expect(screen.getByText('m.gguf')).toBeTruthy());
    fireEvent.click(screen.getByText('Start capture'));
    await waitFor(() => expect(screen.getByText('Selected profile · Completed')).toBeTruthy());
    const saved = vi.mocked(analysisStore).mock.calls.find(c => c[0] === 'save')?.[1] as AnalysisSession;
    expect(saved.model).toBe('m.gguf');
    expect(JSON.stringify(saved)).not.toContain('selected-server-model');
    expect(saved.config).toMatchObject({ driver: '621.14', set: 'basic', replayMode: 'kernel', exitStatus: 0, outputPath: 'C:/data/capture.ncu-rep', instrumentation: true });
    expect(saved.profiler).toBe('Nsight Compute 2026.4');
    expect(saved.warnings).toEqual(['Instrumented capture', 'Imported warning']);
    expect(onBusy).toHaveBeenCalledWith(true, 'capture');
  });
  it('records a failed capture with the profiler explanation instead of claiming success', async () => {
    vi.mocked(capabilities).mockResolvedValue(present);
    vi.mocked(pickFile).mockResolvedValue('C:/models/m.gguf');
    vi.mocked(runCapture).mockResolvedValue(capture({ exit_status: 1, report: null, output_path: null, import_error: 'Nsight Compute did not write a report file.', stderr_tail: '==ERROR== Profiling is not supported on this device' }));
    workspace();
    await waitFor(() => expect(screen.getByText('Start capture')).toBeTruthy());
    fireEvent.click(screen.getByText('Choose model file…'));
    await waitFor(() => expect(screen.getByText('m.gguf')).toBeTruthy());
    fireEvent.click(screen.getByText('Start capture'));
    await waitFor(() => expect(screen.getByText('Selected profile · Failed')).toBeTruthy());
    expect(screen.getAllByRole('alert').some(a => /did not write a report file/.test(a.textContent ?? ''))).toBe(true);
    const saved = vi.mocked(analysisStore).mock.calls.find(c => c[0] === 'save')?.[1] as AnalysisSession;
    expect(saved.report).toBeUndefined();
    expect(saved.config.profilerMessages).toMatch(/not supported on this device/);
  });
  it('does not attribute an imported CSV to the selected model', async () => {
    vi.mocked(capabilities).mockResolvedValue(missing);
    const { importProfile } = await import('../profiling');
    vi.mocked(importProfile).mockResolvedValue({ schema: 1, kernels: [], warnings: [] });
    workspace();
    const file = new File(['csv'], 'fixture.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve('csv') });
    fireEvent.change(screen.getByLabelText('Profiler report (.csv)'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText('Selected profile · Completed')).toBeTruthy());
    const saved = vi.mocked(analysisStore).mock.calls.find(c => c[0] === 'save')?.[1] as AnalysisSession;
    expect(saved.model).toBe('');
    expect(JSON.stringify(saved)).not.toContain('selected-server-model');
  });
});
