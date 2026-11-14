//! User-initiated Nsight Compute capture of an application-owned workload.
//!
//! The profiler launches `llama-bench` with a model file the user selected, so
//! the captured process and its model are known. Nothing attaches to existing
//! processes, nothing is elevated, and the import-only path remains available.
use crate::llamabench::BenchOptions;
use crate::{profiling, tools};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CaptureOptions {
    /// Nsight Compute section set: `basic` (default) or `full`.
    pub set: String,
    pub launch_count: u32,
    pub launch_skip: u32,
    pub replay_mode: String,
    pub timeout_seconds: u64,
    pub kernel_filter: Option<String>,
    pub workload: BenchOptions,
}
impl CaptureOptions {
    pub fn validate(&self) -> Result<(), String> {
        if !["basic", "full"].contains(&self.set.as_str()) {
            return Err("Section set must be basic or full".into());
        }
        if !["kernel", "application"].contains(&self.replay_mode.as_str()) {
            return Err("Replay mode must be kernel or application".into());
        }
        if !(1..=2000).contains(&self.launch_count) {
            return Err("Collect 1–2000 kernel launches".into());
        }
        if self.launch_skip > 1_000_000 {
            return Err("Skip at most 1,000,000 kernel launches".into());
        }
        if !(30..=3600).contains(&self.timeout_seconds) {
            return Err("Timeout must be 30–3600 seconds".into());
        }
        if let Some(filter) = &self.kernel_filter {
            if filter.is_empty()
                || filter.len() > 128
                || filter.starts_with('-')
                || filter.chars().any(char::is_control)
            {
                return Err(
                    "Kernel filter must be 1–128 printable characters and not start with '-'"
                        .into(),
                );
            }
        }
        self.workload.validate()
    }
    /// `ncu [options] <application> [application arguments]`.
    pub fn args(&self, report_base: &Path, workload: &Path, model: &Path) -> Vec<OsString> {
        let mut args: Vec<OsString> = vec![
            "--target-processes".into(),
            "all".into(),
            "--replay-mode".into(),
            self.replay_mode.clone().into(),
            "--set".into(),
            self.set.clone().into(),
            "--launch-skip".into(),
            self.launch_skip.to_string().into(),
            "--launch-count".into(),
            self.launch_count.to_string().into(),
        ];
        if let Some(filter) = &self.kernel_filter {
            args.push("--kernel-name".into());
            args.push(format!("regex:{filter}").into());
        }
        args.extend([
            "--force-overwrite".into(),
            "--export".into(),
            report_base.into(),
        ]);
        args.push(workload.into());
        args.extend(self.workload.args(model));
        args
    }
}

pub fn export_args(report: &Path) -> Vec<OsString> {
    vec![
        "--import".into(),
        report.into(),
        "--page".into(),
        "raw".into(),
        "--csv".into(),
        "--print-units".into(),
        "base".into(),
    ]
}

#[derive(Clone, Debug, Serialize)]
pub struct GpuInfo {
    pub name: String,
    pub architecture: Option<String>,
    pub driver: Option<String>,
}
pub fn gpus() -> Result<Vec<GpuInfo>, String> {
    let nvml = nvml_wrapper::Nvml::init().map_err(|e| e.to_string())?;
    let driver = nvml.sys_driver_version().ok();
    let count = nvml.device_count().map_err(|e| e.to_string())?;
    Ok((0..count)
        .filter_map(|i| nvml.device_by_index(i).ok())
        .map(|d| GpuInfo {
            name: d.name().unwrap_or_else(|_| "NVIDIA GPU".into()),
            architecture: d.architecture().ok().map(|a| format!("{a:?}")),
            driver: driver.clone(),
        })
        .collect())
}

#[derive(Debug, Serialize)]
pub struct CaptureResult {
    pub started_at: String,
    pub command: Vec<String>,
    pub export_command: Option<Vec<String>>,
    pub exit_status: Option<i32>,
    pub export_status: Option<i32>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub seconds: f64,
    pub stderr_tail: String,
    pub stdout_tail: String,
    pub output_path: Option<String>,
    pub profiler_version: Option<String>,
    pub gpus: Vec<GpuInfo>,
    pub model_file: String,
    pub report: Option<profiling::Report>,
    pub import_error: Option<String>,
    pub warnings: Vec<String>,
}

fn tail(text: &str, chars: usize) -> String {
    let text = text.trim();
    let start = text
        .char_indices()
        .rev()
        .nth(chars.saturating_sub(1))
        .map(|(i, _)| i)
        .unwrap_or(0);
    text[start..].into()
}

pub async fn run(
    ncu: &Path,
    workload: &Path,
    model: &Path,
    options: &CaptureOptions,
    output_dir: PathBuf,
    cancel: &CancellationToken,
) -> Result<CaptureResult, String> {
    let started_at = chrono::Utc::now();
    let dir = output_dir.join(started_at.format("%Y%m%dT%H%M%SZ").to_string());
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create capture folder: {e}"))?;
    let base = dir.join("capture");
    let report_file = dir.join("capture.ncu-rep");
    let profiler_version = tools::probe(ncu, &["--version"])
        .await
        .ok()
        .filter(|o| o.succeeded())
        .map(|o| o.stdout.trim().lines().next().unwrap_or("").to_owned())
        .filter(|v| !v.is_empty());
    let gpus = tokio::task::spawn_blocking(gpus)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let args = options.args(&base, workload, model);
    let out = tools::run(
        ncu,
        &args,
        Some(&dir),
        Duration::from_secs(options.timeout_seconds),
        cancel,
        1024 * 1024,
    )
    .await?;
    let mut warnings = vec![
        format!(
            "Instrumented capture with {} replay: timings and cache behavior differ from normal inference and must not be compared with unprofiled throughput.",
            options.replay_mode
        ),
        "The workload is llama-bench (llama_decode on synthetic tokens), not the model server; tokenization and sampling are excluded.".to_owned(),
    ];
    if out.timed_out {
        warnings.push(format!(
            "Capture exceeded the {} s limit and its process tree was terminated; any report is incomplete.",
            options.timeout_seconds
        ));
    }
    if out.cancelled {
        warnings.push(
            "Capture was cancelled and its process tree was terminated; any report is incomplete."
                .into(),
        );
    }
    if !out.succeeded() && !out.cancelled && !out.timed_out {
        warnings.push(format!(
            "Nsight Compute exited with status {}. Unsupported GPU architecture, driver model or counter permissions are common causes; no elevation was attempted.",
            out.status.map(|s| s.to_string()).unwrap_or_else(|| "unknown".into())
        ));
    }
    let mut result = CaptureResult {
        started_at: started_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        command: tools::display_args(ncu, &args),
        export_command: None,
        exit_status: out.status,
        export_status: None,
        timed_out: out.timed_out,
        cancelled: out.cancelled,
        seconds: out.seconds,
        stderr_tail: out.stderr_tail(),
        stdout_tail: tail(&out.stdout, 4000),
        output_path: None,
        profiler_version,
        gpus,
        model_file: model
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        report: None,
        import_error: None,
        warnings,
    };
    if !report_file.is_file() {
        result.import_error = Some("Nsight Compute did not write a report file.".into());
        if std::fs::read_dir(&dir).is_ok_and(|mut d| d.next().is_none()) {
            let _ = std::fs::remove_dir(&dir);
        }
        return Ok(result);
    }
    result.output_path = Some(report_file.to_string_lossy().into_owned());
    // Exporting a saved report is read-only and is still attempted after a
    // failed or interrupted capture so partial data is not silently dropped.
    let export = export_args(&report_file);
    result.export_command = Some(tools::display_args(ncu, &export));
    let exported = tools::run(
        ncu,
        &export,
        Some(&dir),
        Duration::from_secs(180),
        &CancellationToken::new(),
        8 * 1024 * 1024 + 1,
    )
    .await?;
    result.export_status = exported.status;
    if exported.truncated {
        result.import_error = Some(
            "Exported CSV exceeds 8 MiB. Reduce the launch count or use the basic section set."
                .into(),
        );
    } else if !exported.succeeded() {
        result.import_error = Some(format!("CSV export failed: {}", exported.stderr_tail()));
    } else {
        let csv = exported.stdout;
        match tokio::task::spawn_blocking(move || profiling::import(&csv)).await {
            Ok(Ok(report)) => result.report = Some(report),
            Ok(Err(e)) => result.import_error = Some(e),
            Err(e) => result.import_error = Some(e.to_string()),
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn options() -> CaptureOptions {
        CaptureOptions {
            set: "basic".into(),
            launch_count: 100,
            launch_skip: 0,
            replay_mode: "kernel".into(),
            timeout_seconds: 600,
            kernel_filter: None,
            workload: BenchOptions {
                n_prompt: 64,
                n_gen: 16,
                repetitions: 1,
                gpu_layers: -1,
                threads: None,
                combined: false,
            },
        }
    }
    #[test]
    fn options_are_bounded_and_enumerated() {
        assert!(options().validate().is_ok());
        for change in [
            (|o: &mut CaptureOptions| o.set = "full; whoami".into()) as fn(&mut CaptureOptions),
            |o| o.replay_mode = "range".into(),
            |o| o.launch_count = 0,
            |o| o.launch_count = 5000,
            |o| o.timeout_seconds = 5,
            |o| o.kernel_filter = Some("--config-file".into()),
            |o| o.kernel_filter = Some("a\nb".into()),
            |o| o.workload.repetitions = 0,
        ] {
            let mut o = options();
            change(&mut o);
            assert!(o.validate().is_err());
        }
    }
    #[test]
    fn application_follows_profiler_options() {
        let mut o = options();
        o.kernel_filter = Some("mul_mat".into());
        let args: Vec<String> = o
            .args(
                Path::new("out/capture"),
                Path::new("llama-bench.exe"),
                Path::new("m.gguf"),
            )
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let app = args.iter().position(|a| a == "llama-bench.exe").unwrap();
        assert_eq!(&args[app + 1..app + 3], ["-m", "m.gguf"]);
        assert!(args[..app]
            .windows(2)
            .any(|w| w == ["--export", "out/capture"]));
        assert!(args[..app]
            .windows(2)
            .any(|w| w == ["--kernel-name", "regex:mul_mat"]));
        assert!(args[..app]
            .windows(2)
            .any(|w| w == ["--launch-count", "100"]));
        assert!(!args.iter().any(|a| a.contains("attach")));
    }
    #[test]
    fn export_uses_raw_csv_in_base_units() {
        let args: Vec<String> = export_args(Path::new("x.ncu-rep"))
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "--import",
                "x.ncu-rep",
                "--page",
                "raw",
                "--csv",
                "--print-units",
                "base"
            ]
        );
    }
    #[test]
    fn tail_respects_character_boundaries() {
        assert_eq!(tail("héllo wörld", 5), "wörld");
        assert_eq!(tail("short", 100), "short");
    }
}
