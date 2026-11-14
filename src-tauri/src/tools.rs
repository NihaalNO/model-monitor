//! Discovery and bounded execution of user-installed profiling tools.
//!
//! Every process is started from a validated executable path with an explicit
//! argument vector. No shell is involved, nothing is elevated, and only the
//! process tree this module started is ever terminated.
use serde::Serialize;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tool {
    Ncu,
    Nsys,
    LlamaBench,
}
impl Tool {
    pub fn stem(self) -> &'static str {
        match self {
            Tool::Ncu => "ncu",
            Tool::Nsys => "nsys",
            Tool::LlamaBench => "llama-bench",
        }
    }
    pub fn file_name(self) -> String {
        if cfg!(windows) {
            format!("{}.exe", self.stem())
        } else {
            self.stem().into()
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Located {
    Found(PathBuf),
    NotDetected,
    PermissionDenied,
    Invalid(String),
}

fn check(candidate: &Path, denied: &mut bool) -> bool {
    match candidate.metadata() {
        Ok(m) => m.is_file(),
        Err(e) => {
            if e.kind() == std::io::ErrorKind::PermissionDenied {
                *denied = true;
            }
            false
        }
    }
}

/// Directories checked after PATH. Only vendor default install locations.
fn default_dirs(tool: Tool) -> Vec<PathBuf> {
    let mut dirs = vec![];
    if tool != Tool::Ncu {
        return dirs;
    }
    if cfg!(windows) {
        if let Some(root) = std::env::var_os("ProgramFiles") {
            let vendor = Path::new(&root).join("NVIDIA Corporation");
            if let Ok(entries) = std::fs::read_dir(&vendor) {
                for entry in entries.flatten() {
                    if !entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("Nsight Compute")
                    {
                        continue;
                    }
                    dirs.push(entry.path());
                    if let Ok(targets) = std::fs::read_dir(entry.path().join("target")) {
                        dirs.extend(targets.flatten().map(|t| t.path()));
                    }
                }
            }
        }
    } else {
        dirs.push("/usr/local/cuda/bin".into());
        if let Ok(entries) = std::fs::read_dir("/opt/nvidia/nsight-compute") {
            dirs.extend(entries.flatten().map(|e| e.path()));
        }
    }
    dirs
}

/// A user-chosen path must be absolute and name the expected executable.
pub fn validate_custom(tool: Tool, custom: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(custom.trim());
    if !path.is_absolute() {
        return Err("Tool path must be absolute".into());
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name != tool.file_name() {
        return Err(format!("Expected an executable named {}", tool.file_name()));
    }
    Ok(path)
}

pub fn locate_in(tool: Tool, custom: Option<&str>, search: &[PathBuf]) -> Located {
    let mut denied = false;
    if let Some(custom) = custom.filter(|c| !c.trim().is_empty()) {
        return match validate_custom(tool, custom) {
            Err(e) => Located::Invalid(e),
            Ok(path) if check(&path, &mut denied) => Located::Found(path),
            Ok(_) if denied => Located::PermissionDenied,
            Ok(_) => Located::Invalid("Configured tool path does not exist".into()),
        };
    }
    for dir in search {
        let candidate = dir.join(tool.file_name());
        if check(&candidate, &mut denied) {
            return Located::Found(candidate);
        }
    }
    if denied {
        Located::PermissionDenied
    } else {
        Located::NotDetected
    }
}

pub fn locate(tool: Tool, custom: Option<&str>) -> Located {
    let mut search: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    search.extend(default_dirs(tool));
    locate_in(tool, custom, &search)
}

pub fn require(tool: Tool, custom: Option<&str>) -> Result<PathBuf, String> {
    match locate(tool, custom) {
        Located::Found(path) => Ok(path),
        Located::NotDetected => Err(format!(
            "{} was not found on PATH or in a default install location. Choose its location in Settings; nothing is installed automatically.",
            tool.file_name()
        )),
        Located::PermissionDenied => Err(format!(
            "Access was denied while checking {}. No elevation is attempted.",
            tool.file_name()
        )),
        Located::Invalid(e) => Err(e),
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Output {
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
    pub seconds: f64,
}
impl Output {
    pub fn succeeded(&self) -> bool {
        self.status == Some(0) && !self.timed_out && !self.cancelled
    }
    /// Last part of stderr, enough to explain a failure without storing a full log.
    pub fn stderr_tail(&self) -> String {
        let text = self.stderr.trim();
        let start = text
            .char_indices()
            .rev()
            .nth(3999)
            .map(|(i, _)| i)
            .unwrap_or(0);
        text[start..].into()
    }
}

/// Reads to end of stream, retaining at most `cap` bytes so a chatty child
/// cannot exhaust memory or block on a full pipe.
async fn drain<R: tokio::io::AsyncRead + Unpin>(mut reader: R, cap: usize) -> (Vec<u8>, bool) {
    let mut kept = Vec::new();
    let mut truncated = false;
    let mut chunk = vec![0u8; 16 * 1024];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let room = cap.saturating_sub(kept.len());
                if n > room {
                    truncated = true;
                }
                kept.extend_from_slice(&chunk[..n.min(room)]);
            }
        }
    }
    (kept, truncated)
}

/// Terminates the child and the descendants it started (a profiler launches
/// the workload as its own child). Never targets any other process.
async fn kill_tree(pid: Option<u32>, child: &mut tokio::process::Child) {
    if let Some(pid) = pid {
        #[cfg(windows)]
        {
            let taskkill = std::env::var_os("SystemRoot")
                .map(|r| Path::new(&r).join("System32").join("taskkill.exe"))
                .unwrap_or_else(|| "taskkill.exe".into());
            let mut cmd = tokio::process::Command::new(taskkill);
            cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000);
            let _ = cmd.status().await;
        }
        #[cfg(unix)]
        {
            // The child was started as the leader of its own process group.
            let _ = tokio::process::Command::new("kill")
                .args(["-KILL", "--", &format!("-{pid}")])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
    }
    let _ = child.kill().await;
}

pub async fn run(
    program: &Path,
    args: &[OsString],
    cwd: Option<&Path>,
    timeout: Duration,
    cancel: &CancellationToken,
    stdout_cap: usize,
) -> Result<Output, String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    #[cfg(unix)]
    cmd.process_group(0);
    let started = Instant::now();
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            format!(
                "Permission denied starting {}. No elevation is attempted.",
                program.display()
            )
        } else {
            format!("Could not start {}: {e}", program.display())
        }
    })?;
    let pid = child.id();
    let stdout = child.stdout.take().ok_or("Child stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("Child stderr unavailable")?;
    let out_task = tokio::spawn(drain(stdout, stdout_cap));
    let err_task = tokio::spawn(drain(stderr, 256 * 1024));
    let (status, timed_out, cancelled) = tokio::select! {
        status = child.wait() => (status.ok().and_then(|s| s.code()), false, false),
        _ = cancel.cancelled() => { kill_tree(pid, &mut child).await; (None, false, true) }
        _ = tokio::time::sleep(timeout) => { kill_tree(pid, &mut child).await; (None, true, false) }
    };
    // A surviving grandchild could hold the pipe open; never wait on it forever.
    let finish = |task: tokio::task::JoinHandle<(Vec<u8>, bool)>| async move {
        match tokio::time::timeout(Duration::from_secs(5), task).await {
            Ok(Ok(result)) => result,
            _ => (Vec::new(), true),
        }
    };
    let (stdout, out_truncated) = finish(out_task).await;
    let (stderr, _) = finish(err_task).await;
    Ok(Output {
        status,
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        timed_out,
        cancelled,
        truncated: out_truncated,
        seconds: started.elapsed().as_secs_f64(),
    })
}

/// Short, side-effect-free invocation such as `--version`.
pub async fn probe(program: &Path, args: &[&str]) -> Result<Output, String> {
    let args: Vec<OsString> = args.iter().map(OsString::from).collect();
    run(
        program,
        &args,
        None,
        Duration::from_secs(15),
        &CancellationToken::new(),
        64 * 1024,
    )
    .await
}

pub fn display_args(program: &Path, args: &[OsString]) -> Vec<String> {
    std::iter::once(program.to_string_lossy().into_owned())
        .chain(args.iter().map(|a| a.to_string_lossy().into_owned()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn cargo() -> PathBuf {
        PathBuf::from(env!("CARGO"))
    }
    #[test]
    fn custom_paths_must_be_absolute_and_named_for_the_tool() {
        assert!(validate_custom(Tool::Ncu, "ncu.exe").is_err());
        let wrong = std::env::current_exe().unwrap();
        assert!(matches!(
            locate_in(Tool::Ncu, Some(wrong.to_str().unwrap()), &[]),
            Located::Invalid(_)
        ));
        let missing = std::env::temp_dir()
            .join("no-such-dir")
            .join(Tool::LlamaBench.file_name());
        assert!(matches!(
            locate_in(Tool::LlamaBench, Some(missing.to_str().unwrap()), &[]),
            Located::Invalid(_)
        ));
        assert_eq!(locate_in(Tool::Ncu, None, &[]), Located::NotDetected);
        assert_eq!(locate_in(Tool::Ncu, Some("  "), &[]), Located::NotDetected);
    }
    #[test]
    fn finds_an_executable_in_a_search_directory() {
        let dir = std::env::temp_dir().join(format!("model-monitor-tool-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(Tool::LlamaBench.file_name());
        std::fs::write(&file, b"").unwrap();
        assert_eq!(
            locate_in(Tool::LlamaBench, None, &[dir.clone()]),
            Located::Found(file.clone())
        );
        assert_eq!(
            locate_in(Tool::LlamaBench, Some(file.to_str().unwrap()), &[]),
            Located::Found(file)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[tokio::test]
    async fn captures_exit_status_and_output() {
        let out = probe(&cargo(), &["--version"]).await.unwrap();
        assert!(out.succeeded());
        assert!(out.stdout.starts_with("cargo"));
        let bad = probe(&cargo(), &["--definitely-not-an-option"])
            .await
            .unwrap();
        assert!(!bad.succeeded());
        assert!(bad.status.is_some());
        assert!(!bad.stderr_tail().is_empty());
    }
    #[tokio::test]
    async fn missing_program_is_an_error_not_a_result() {
        let path = std::env::temp_dir().join("model-monitor-missing-tool.exe");
        assert!(probe(&path, &[]).await.is_err());
    }
    fn sleeper() -> (PathBuf, Vec<OsString>) {
        if cfg!(windows) {
            let ping = Path::new(&std::env::var_os("SystemRoot").unwrap())
                .join("System32")
                .join("ping.exe");
            (
                ping,
                ["-n", "60", "127.0.0.1"]
                    .iter()
                    .map(OsString::from)
                    .collect(),
            )
        } else {
            ("/bin/sleep".into(), vec![OsString::from("60")])
        }
    }
    #[tokio::test]
    async fn cancellation_terminates_the_child_promptly() {
        let (program, args) = sleeper();
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            trigger.cancel();
        });
        let out = run(
            &program,
            &args,
            None,
            Duration::from_secs(50),
            &cancel,
            1024,
        )
        .await
        .unwrap();
        assert!(out.cancelled && !out.timed_out && !out.succeeded());
        assert!(out.seconds < 20.0);
    }
    #[tokio::test]
    async fn timeout_terminates_the_child() {
        let (program, args) = sleeper();
        let out = run(
            &program,
            &args,
            None,
            Duration::from_millis(400),
            &CancellationToken::new(),
            1024,
        )
        .await
        .unwrap();
        assert!(out.timed_out && !out.cancelled);
        assert!(out.seconds < 20.0);
    }
    #[tokio::test]
    async fn output_is_bounded() {
        let out = run(
            &cargo(),
            &[OsString::from("--help")],
            None,
            Duration::from_secs(15),
            &CancellationToken::new(),
            32,
        )
        .await
        .unwrap();
        assert!(out.truncated);
        assert_eq!(out.stdout.len(), 32);
    }
}
