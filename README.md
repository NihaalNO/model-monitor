# Local AI Performance Monitor

A desktop app that shows what a local AI model is doing on your computer and why it performs the way it does. It monitors CPU, memory and GPU load, benchmarks models served by Ollama or llama.cpp, and analyses GPU profiler reports. It is built with Tauri 2, Rust, React and TypeScript.

Everything runs on your machine. The app talks only to loopback endpoints, sends no telemetry, and never downloads models or installs tools.

## What it does

### Monitor

- **System load:** CPU usage (overall and per logical processor), memory, swap, and every detected NVIDIA GPU: usage, memory, temperature, power, clocks, memory-controller activity and PCIe throughput.
- **Service and model state:** whether the AI service is connected, which models are installed and loaded, and how much of a loaded model sits on the GPU.
- **Inference processes:** PID, CPU, memory and per-process GPU memory for Ollama, llama.cpp and LM Studio processes. GPU memory is shown only when a per-process source reports it; a device-wide total is never substituted.

### Test

- **Quick Benchmark:** stream a prompt through a model and get separate prompt-processing and generation speeds, token counts and durations, with hardware sampled alongside. Can be cancelled.
- **Advanced Experiments:** fixed short/long workloads and a context-length preset, with warm-ups, repetitions, retained raw trials and summary statistics.
- **llama-bench:** run llama.cpp's benchmark tool directly on a GGUF file. These results are kept apart from server benchmarks because they exclude tokenization and sampling.

### Analyse

- **Findings:** possible performance limits such as low occupancy, memory-throughput pressure, cache misses, memory stalls, launch overhead, GPU memory pressure, power or thermal limits, and context-length effects. Each finding lists its measurements, source, method, confidence, limitations and a next step. Without supporting evidence the app says so instead of guessing.
- **Profiler reports:** capture a report with NVIDIA Nsight Compute, or import one exported as CSV. A capture profiles a short `llama-bench` run that the app starts itself; it never attaches to existing processes.
- **Kernels:** per-kernel call counts and durations, plus mathematical execution (floating point, FP32, FP16, integer, matrix multiply-accumulate, tensor core, data conversion, memory instructions) classified from profiler counters only.
- **Memory:** device memory bytes and throughput, L2 cache hit rate and activity, and memory stalls from the profiler, shown separately from live driver counters and model residency.
- **Attention:** context-scaling charts, model architecture read from the backend, and a KV-cache size estimate with its assumptions stated.

### Keep

- **History:** benchmark runs, experiments, profiling sessions and llama-bench runs are saved in a local SQLite database and survive restarts.
- **Compare:** benchmark runs side by side, and two profiling sessions over the counters they share, with warnings when GPU, driver, profiler version, model or workload differ.
- **Export:** benchmark history as CSV or JSON; any session as JSON.

## How measurements are labelled

Every value is marked as measured, derived, estimated or unavailable, with its source. A few rules hold throughout:

- A missing or unsupported counter is shown as unavailable, never as zero.
- A saved benchmark result is never shown as live generation speed.
- Hardware samples are system-wide unless a value is explicitly per process.
- Precision and tensor-core use are never inferred from a model name, kernel name or quantization label.
- Aggregate GPU memory traffic is never presented as model-weight reads, and total prompt or generation time is never presented as attention cost.
- Profiler captures change timing and cache behaviour, so they are not compared with normal generation speed.

## Finding your way around

| Page | Purpose |
| --- | --- |
| **Home** | Service and model state, and essential load at a glance. |
| **Performance** | Detailed graphs and counters for CPU, memory, GPU, GPU memory and swap; inference processes. |
| **Models** | Installed and loaded models, and backend connection details. |
| **Tests** | Quick Benchmark, Advanced Experiments and llama-bench. |
| **Analysis** | Overview (findings, capture, import), Kernels, Memory, Attention and Profiler Sessions. |
| **History** | Saved benchmark runs, experiments, profiling sessions and llama-bench runs. |
| **Settings** | Provider, endpoint, sampling, charts and optional tool locations. |

You can browse other pages while a test or capture runs; a banner links back to it.

## Requirements

- Node.js 22 LTS or later with npm.
- Current stable Rust with Cargo and rustfmt.
- The platform packages listed in the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

Optional, each enabling the features named:

| Optional component | Enables |
| --- | --- |
| [Ollama](https://ollama.com/) or a running llama.cpp server with a model | Model discovery, benchmarks and experiments |
| NVIDIA GPU with a driver exposing NVML | GPU monitoring |
| [NVIDIA Nsight Compute](https://developer.nvidia.com/nsight-compute) (`ncu`) | Live profiler capture |
| `llama-bench` from a llama.cpp build | llama-bench runs, and the workload for a live capture |

The CUDA Toolkit is not required. Without the optional tools the app still monitors hardware and can import profiler CSV reports captured elsewhere.

### Windows 11

Install Rust with the MSVC toolchain, Visual Studio Build Tools with **Desktop development with C++** and the Windows SDK, and the Microsoft Edge WebView2 Runtime. Open a fresh terminal afterwards.

### Linux

Install Rust and your distribution's Tauri and WebKitGTK development packages. On Debian or Ubuntu:

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev librsvg2-dev libayatana-appindicator3-dev
```

History also needs the system SQLite runtime (`libsqlite3.so.0`).

## Run

```bash
npm install
```

```bash
npm run tauri dev
```

If Ollama is installed but not running, start it with `ollama serve`. The default endpoint is `http://127.0.0.1:11434`; a llama.cpp server is typically on port 8080 and must already have a model loaded. Choose the provider and endpoint in **Settings**.

To run a first test, pick an installed model in **Tests → Quick Benchmark**, enter a prompt and run. Output is capped at 512 tokens.

`npm run dev` opens a browser preview only. It marks hardware monitoring and inference as unavailable; it does not collect anything.

## Profiling tools

`ncu` and `llama-bench` are found on `PATH` or in default install folders. If they live elsewhere, set their location in **Settings → Profiling tools**. **Analysis → Overview** lists what was detected and why anything is unavailable.

To capture a report, choose a GGUF model file, pick a section set (`basic` is faster; `full` collects the instruction, memory and cache counters the Kernels and Memory views use), and start. You can cancel at any time; the profiler and the workload it started are stopped together. Capture files are written to `profiling-captures` in the app data folder and are not deleted automatically.

To import a report captured elsewhere, export it first:

```bash
ncu --import capture.ncu-rep --page raw --csv --print-units base > capture.csv
```

An imported CSV does not record the model, GPU or profiler version, so the app leaves those unrecorded.

The app never elevates privileges or works around counter restrictions. If your GPU, driver or permissions do not allow a capture, it reports the profiler's own explanation.

## Data and privacy

- Only loopback HTTP(S) endpoints are accepted; remote hosts and redirects are rejected.
- Benchmark history and analysis sessions are stored in SQLite in the app data folder. Prompts and generated text are not stored.
- Preferences are kept in the WebView's local storage.
- Up to 200 analysis sessions are kept; you delete them yourself. Benchmark history has no cap and loads 200 runs per page.
- Sampling interval is 500–10000 ms and retained live samples 30–600, both set in Settings.

## Development

```bash
npm run typecheck
npm run lint
npm test
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri build
```

`npm run tauri build` produces a desktop executable; installer bundling is turned off.

| Layer | Implementation |
| --- | --- |
| Desktop | Tauri 2 |
| Native telemetry | sysinfo, nvml-wrapper, WMI on Windows |
| HTTP, processes, cancellation | reqwest, Tokio, CancellationToken |
| Storage | System SQLite |
| UI | React 19, TypeScript, Vite 6, Tailwind 4 |
| Charts and icons | Apache ECharts 6, Lucide |
| Tests | Vitest and Testing Library; Rust unit tests |

## Verification status

Monitoring, benchmarks, experiments, history, architecture discovery and per-process GPU memory have been exercised in the desktop app on Windows 11 with an NVIDIA GPU and Ollama.

Not yet verified against real tools:

- A live Nsight Compute capture, including whether a given GPU, driver and permission set allows one.
- A `llama-bench` run.
- Kernel and memory analysis against a real profiler report; the counter matching follows Nsight Compute's naming convention.
- Building or running on Linux.

Details are in [docs/FINAL_FEATURES_REPORT.md](docs/FINAL_FEATURES_REPORT.md).

## Troubleshooting

- **Cannot find cargo or a linker:** install Rust and the platform build prerequisites, then restart the terminal.
- **Service disconnected:** check that the service is running and its port matches Settings. Try `http://127.0.0.1:11434/api/version` in a browser.
- **No model to select:** install a model with your backend, then refresh **Models**.
- **GPU monitoring unavailable:** install a supported NVIDIA driver and restart the app. CPU and memory monitoring continue without it.
- **A GPU counter is unavailable:** some devices and driver modes do not expose every counter. Unavailable is not zero.
- **Tool not detected:** set its location in **Settings → Profiling tools**.
- **Capture failed:** read the profiler message in the session details; unsupported hardware and counter permissions are the usual causes.
- **Cancelled benchmark:** partial text is kept but no final speed is reported. The backend may take a moment to release the GPU.
- **Repeated runs differ:** model loading, prompt caching, temperature and other workloads all change results.

## More documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Metric definitions](docs/METRICS.md) and [profiling metrics](docs/PROFILING_METRICS.md)
- [Profiling requirements and limitations](docs/PROFILING_LIMITATIONS.md)
- [Design system](docs/DESIGN_SYSTEM.md)

## Feature flags

Optional features can be switched off per build with [Flagsmith](https://www.flagsmith.com/). Flags are fetched **at build time only**; the running app never contacts Flagsmith, so the loopback-only, no-telemetry behaviour above still holds.

| Flag | Controls |
| --- | --- |
| `gpu_monitoring` | NVIDIA GPU telemetry |
| `advanced_experiments` | Tests → Advanced Experiments and History → Experiments |
| `llama_bench` | Tests → llama-bench and History → llama-bench |
| `profiler_capture` | Live Nsight Compute capture |
| `profiler_csv_import` | Importing profiler CSV reports |
| `performance_findings` | Findings panels in Analysis |
| `attention_analysis` | Analysis → Attention |
| `session_compare` | Comparing benchmark runs and profiling sessions |
| `history_export` | CSV and JSON export |

Toggle a flag in the Flagsmith dashboard for the Development or Production environment, then rebuild:

```bash
FLAGSMITH_ENVIRONMENT_KEY=<environment key> npm run build
```

`npm run build` fetches flags first (`npm run flags` fetches them alone) and writes `src/generated/flags.json`, which is not committed. Set `FLAGSMITH_API_URL` to use a self-hosted Flagsmith. Without a key, or if Flagsmith is unreachable, the build keeps the last fetched values; with no fetched values every feature is enabled. `npm run dev` uses whatever values were last fetched.
