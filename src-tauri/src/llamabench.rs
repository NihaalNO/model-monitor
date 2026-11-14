//! Direct `llama-bench` execution. Results are kept separate from server API
//! benchmarks: llama-bench times `llama_decode` only and, per its README,
//! excludes tokenization and sampling.
use crate::tools;
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BenchOptions {
    pub n_prompt: u32,
    pub n_gen: u32,
    pub repetitions: u32,
    pub gpu_layers: i32,
    pub threads: Option<u32>,
    /// Also run the combined prompt-processing + generation (`-pg`) test.
    pub combined: bool,
}
impl BenchOptions {
    pub fn validate(&self) -> Result<(), String> {
        if self.n_prompt > 16384 || self.n_gen > 4096 {
            return Err("Use at most 16384 prompt tokens and 4096 generated tokens".into());
        }
        if self.n_prompt == 0 && self.n_gen == 0 {
            return Err("Enable at least one of the prompt-processing or generation tests".into());
        }
        if !(1..=20).contains(&self.repetitions) {
            return Err("Repetitions must be 1–20".into());
        }
        if !(-1..=999).contains(&self.gpu_layers) {
            return Err("GPU layers must be -1 (all) to 999".into());
        }
        if self.threads.is_some_and(|t| !(1..=256).contains(&t)) {
            return Err("Threads must be 1–256".into());
        }
        if self.combined && (self.n_prompt == 0 || self.n_gen == 0) {
            return Err("The combined test needs both prompt and generation token counts".into());
        }
        Ok(())
    }
    /// Argument vector using only options documented in the llama-bench README.
    pub fn args(&self, model: &Path) -> Vec<OsString> {
        let mut args: Vec<OsString> = vec!["-m".into(), model.into()];
        let mut push = |flag: &str, value: String| {
            args.push(flag.into());
            args.push(value.into());
        };
        push("-p", self.n_prompt.to_string());
        push("-n", self.n_gen.to_string());
        if self.combined {
            push("-pg", format!("{},{}", self.n_prompt, self.n_gen));
        }
        push("-r", self.repetitions.to_string());
        push("-ngl", self.gpu_layers.to_string());
        if let Some(threads) = self.threads {
            push("-t", threads.to_string());
        }
        push("-o", "jsonl".into());
        args
    }
}

/// The model must be an existing GGUF file; the magic is checked so an
/// arbitrary file is never handed to the tool.
pub fn validate_model(model: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(model.trim());
    if !path.is_absolute() {
        return Err("Choose a GGUF model file".into());
    }
    let mut magic = [0u8; 4];
    std::fs::File::open(&path)
        .and_then(|mut f| f.read_exact(&mut magic))
        .map_err(|e| format!("Could not read model file: {e}"))?;
    if &magic != b"GGUF" {
        return Err("The selected file is not a GGUF model".into());
    }
    Ok(path)
}

/// Accepts the documented `json` (array) and `jsonl` (one object per line)
/// formats. Records without a finite reported rate are rejected rather than
/// filled in.
pub fn parse(stdout: &str) -> Result<Vec<serde_json::Value>, String> {
    let text = stdout.trim();
    let candidates: Vec<serde_json::Value> = if text.starts_with('[') {
        serde_json::from_str(text).map_err(|e| format!("Invalid llama-bench JSON: {e}"))?
    } else {
        text.lines()
            .map(str::trim)
            .filter(|l| l.starts_with('{'))
            .map(|l| serde_json::from_str(l).map_err(|e| format!("Invalid llama-bench JSONL: {e}")))
            .collect::<Result<_, _>>()?
    };
    if candidates.is_empty() {
        return Err("llama-bench printed no benchmark records".into());
    }
    for record in &candidates {
        let number = |key: &str| record[key].as_f64().filter(|n| n.is_finite() && *n >= 0.0);
        if !record.is_object()
            || number("avg_ts").is_none()
            || number("avg_ns").is_none()
            || record["n_prompt"].as_u64().is_none()
            || record["n_gen"].as_u64().is_none()
        {
            return Err(
                "llama-bench record is missing n_prompt, n_gen, avg_ns or avg_ts; output format not recognized"
                    .into(),
            );
        }
    }
    Ok(candidates)
}

#[derive(Debug, Serialize)]
pub struct BenchRun {
    pub command: Vec<String>,
    pub exit_status: Option<i32>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub seconds: f64,
    pub stdout: String,
    pub stderr_tail: String,
    pub records: Vec<serde_json::Value>,
    pub parse_error: Option<String>,
}

pub async fn run(
    program: &Path,
    model: &Path,
    options: &BenchOptions,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<BenchRun, String> {
    let args = options.args(model);
    let out = tools::run(
        program,
        &args,
        None,
        std::time::Duration::from_secs(1800),
        cancel,
        4 * 1024 * 1024,
    )
    .await?;
    let (records, parse_error) = if out.succeeded() {
        match parse(&out.stdout) {
            Ok(records) => (records, None),
            Err(e) => (vec![], Some(e)),
        }
    } else {
        (vec![], None)
    };
    Ok(BenchRun {
        command: tools::display_args(program, &args),
        exit_status: out.status,
        timed_out: out.timed_out,
        cancelled: out.cancelled,
        seconds: out.seconds,
        stderr_tail: out.stderr_tail(),
        stdout: out.stdout,
        records,
        parse_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn options() -> BenchOptions {
        BenchOptions {
            n_prompt: 512,
            n_gen: 128,
            repetitions: 3,
            gpu_layers: -1,
            threads: None,
            combined: false,
        }
    }
    #[test]
    fn builds_documented_arguments_without_a_shell() {
        let args: Vec<String> = options()
            .args(Path::new("C:/models/a b; rm.gguf"))
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "-m",
                "C:/models/a b; rm.gguf",
                "-p",
                "512",
                "-n",
                "128",
                "-r",
                "3",
                "-ngl",
                "-1",
                "-o",
                "jsonl"
            ]
        );
        let mut combined = options();
        combined.combined = true;
        combined.threads = Some(8);
        let args = combined.args(Path::new("m.gguf"));
        assert!(args.windows(2).any(|w| w[0] == "-pg" && w[1] == "512,128"));
        assert!(args.windows(2).any(|w| w[0] == "-t" && w[1] == "8"));
    }
    #[test]
    fn rejects_out_of_range_options() {
        assert!(options().validate().is_ok());
        for change in [
            (|o: &mut BenchOptions| o.repetitions = 0) as fn(&mut BenchOptions),
            |o| o.n_prompt = 20000,
            |o| {
                o.n_prompt = 0;
                o.n_gen = 0
            },
            |o| o.gpu_layers = -2,
            |o| o.threads = Some(0),
            |o| {
                o.combined = true;
                o.n_gen = 0
            },
        ] {
            let mut o = options();
            change(&mut o);
            assert!(o.validate().is_err());
        }
    }
    const LINE: &str = r#"{"build_commit": "8cf427ff", "build_number": 5163, "backends": "CUDA", "model_filename": "m.gguf", "n_prompt": 512, "n_gen": 0, "avg_ns": 70497220, "stddev_ns": 883196, "avg_ts": 7263.609157, "stddev_ts": 90.940578, "samples_ns": [ 71551000, 71222800 ],"samples_ts": [ 7155.74, 7188.71 ]}"#;
    #[test]
    fn parses_jsonl_and_json_without_inventing_values() {
        let jsonl = format!(
            "warning: noise before records\n{LINE}\n{}\n",
            LINE.replace("\"n_gen\": 0", "\"n_gen\": 128")
        );
        let records = parse(&jsonl).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0]["avg_ts"], 7263.609157);
        assert_eq!(records[1]["n_gen"], 128);
        assert_eq!(parse(&format!("[{LINE}]")).unwrap().len(), 1);
    }
    #[test]
    fn rejects_empty_or_unrecognized_output() {
        assert!(parse("").is_err());
        assert!(parse("| model | size |\n| --- | --- |").is_err());
        assert!(parse(r#"{"n_prompt":1,"n_gen":1,"avg_ns":5}"#).is_err());
        assert!(parse(r#"{"n_prompt":1,"n_gen":1,"avg_ns":5,"avg_ts":"fast"}"#).is_err());
        assert!(parse("{not json}").is_err());
    }
    #[test]
    fn model_must_be_a_gguf_file() {
        let dir = std::env::temp_dir();
        let good = dir.join(format!("model-monitor-{}.gguf", std::process::id()));
        let bad = dir.join(format!("model-monitor-{}.bin", std::process::id()));
        std::fs::write(&good, b"GGUF\x03\0\0\0").unwrap();
        std::fs::write(&bad, b"MZ\x90\0rest").unwrap();
        assert!(validate_model(good.to_str().unwrap()).is_ok());
        assert!(validate_model(bad.to_str().unwrap()).is_err());
        assert!(validate_model("relative.gguf").is_err());
        assert!(validate_model(dir.join("absent.gguf").to_str().unwrap()).is_err());
        std::fs::remove_file(good).unwrap();
        std::fs::remove_file(bad).unwrap();
    }
}
