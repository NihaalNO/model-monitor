# Final feature completion report — 15 November 2026

Scope: the remaining backlog F-02 to F-09 and Windows acceptance V-01 from the final feature plan. F-01 (dashboard and navigation) was already delivered in `fe9832b` and is unchanged apart from two added secondary views. Phase 01–03 behavior is preserved; the import-first profiler remains available as the fallback.

## Status

| Item | Status | What exists | What was actually verified |
| --- | --- | --- | --- |
| F-01 Dashboard and navigation | Implemented | Seven destinations; `llama-bench` added as a secondary view under Tests and History | Real desktop WebView screenshots at 1366×768, 1600×900 and 1920×1080 with live hardware data; no page-level horizontal overflow |
| F-02 Nsight Compute capture | Implemented, **real capture unverified** | Tool discovery (PATH, default install folders, or a location chosen in Settings), `--version` and `--list-sets` probes, GPU/driver/architecture from NVML, user-started capture of an app-launched `llama-bench`, cancellation, time limit, process-tree cleanup, export and import through the existing CSV pipeline | Argument construction, option bounds, cancellation, timeout, output bounding and exit-status capture are tested against real child processes. **`ncu` is not installed on the development machine, so no real capture was run.** The app reports it as Not detected and keeps CSV import available |
| F-03 Mathematical execution | Implemented, real report unverified | Counter-based classification of floating-point, FP32, FP16, integer, matrix multiply-accumulate, tensor-core, conversion, memory instructions, stalls, occupancy and duration, each with its source counters | Unit tests and layout check with synthetic reports only. Counter-name patterns follow Nsight Compute's naming convention and have not been checked against a real capture from this GPU |
| F-04 Memory traffic | Implemented, real report unverified | Separate DRAM bytes, DRAM throughput, percent-of-peak, L2 hit rate, L2 activity and stalls from the profiler; live memory-controller utilization, PCIe and VRAM from NVML; backend-reported model residency; explicit unavailable entries for theoretical peak bandwidth, weight-read traffic and copy attribution | Live counters and residency verified in the desktop app. Profiler-measured rows verified with synthetic reports only |
| F-05 Attention and context | Implemented | Architecture metadata from Ollama `/api/show` (llama.cpp reports context and embedding only), MHA/GQA/MQA naming from reported head counts, KV precision selector, four context charts, context-length finding, estimated KV curve and KV-versus-free-memory check, name-identified attention kernel durations | Real metadata read from a local model (48 layers, 16 heads, KV heads unreported). A real controlled experiment completed and persisted |
| F-06 `llama-bench` | Implemented, **real run unverified** | Detection, `--list-devices` probe, GGUF file picker with magic check, pp/tg/pg options, JSON and JSONL parsing, raw output retention, separate history and export | Parser tested against the README's documented output. **`llama-bench` is not installed on the development machine, so no real benchmark was run** |
| F-07 Performance findings | Implemented | Findings for occupancy, compute throughput, memory throughput, L2 hit rate, memory stalls, launch overhead, VRAM, power, temperature, KV-cache pressure and context-length change. Each carries measurements, source, method, explanation, confidence, limitations and next step | Unit tested. Without supporting counters the app shows "Insufficient profiling evidence" |
| F-08 Session comparison and export | Implemented | Two-session comparison over shared same-unit counters, warnings for differing or unrecorded GPU, driver, profiler version, model, workload, section set, replay mode, metric set and launch count; named JSON export | Save, reopen after app restart and comparison verified in the desktop app. Existing Phase 02 benchmark history was intact. The native save dialog itself was not clicked through |
| F-09 Per-process GPU memory | Implemented, supported on this machine | NVML process accounting where the driver reports it; Windows GPU performance counters otherwise; unavailable with a reason elsewhere | Verified live: `llama-server.exe` showed 4.78 GiB while the device total was 5.12 GiB |
| V-01 Windows acceptance | Partial | — | See below |
| V-02 Linux | Deferred | Platform branches compile-guarded | Not built or run on Linux; no compatibility is claimed |

## Validation

- Rust: 41 tests pass (23 before), `cargo fmt --check` clean, debug build succeeds.
- Frontend: 67 tests pass across 12 files (42 before); typecheck, ESLint and production build succeed.
- Desktop app on Windows 11 with an RTX 3050 6 GB Laptop GPU, driver 621.14, Ollama 0.40.16: live monitoring, per-process GPU memory, model architecture discovery, a real "Short prompt / short generation" experiment (3 measured repetitions), persistence across restart, history and all new views were exercised in the actual WebView.
- Kernels, Memory and comparison layouts were checked with two synthetic CSV files whose names and kernel names are prefixed `SYNTHETIC`. They were deleted from the app's history afterwards and are not in the repository.

## Not verified

- Any real Nsight Compute capture, including whether this GPU, driver model and permission set allow one. `--force-overwrite` and `--print-units base` are taken from the Nsight Compute CLI documentation and were not executed.
- Any real `llama-bench` run or its current output format.
- Classification and memory analysis against a real profiler report.
- Native file dialogs (tool location, GGUF model, JSON export) by hand.
- Quick Benchmark was not re-run; its code path is unchanged apart from sharing the single operation slot with the new tools.

## Design notes

- `tools.rs` starts only validated executables with an explicit argument vector. There is no shell, no elevation, and only the process tree the app started is terminated (`taskkill /T` on Windows, a process group on Linux).
- Captures, `llama-bench` runs and server benchmarks share one operation slot, so they never overlap and one cancel command stops whichever is active.
- A live capture attributes the model to the GGUF file the profiler launched. An imported CSV records no model, GPU or profiler version, and nothing is filled in from the model selected in the app.
- Capture reports are written under the app data folder in `profiling-captures/`. They are not deleted automatically.
- Storage stays at schema version 2. `llama-bench` runs are stored as a third session kind with raw output in the detail record.
