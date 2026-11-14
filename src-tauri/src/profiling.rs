//! Profiler capability inventory and validated Nsight Compute CSV import.
//! Live capture lives in `capture.rs` and reuses `import` below.
use crate::tools::{self, Located, Tool};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Serialize)]
pub struct Capability {
    pub name: String,
    pub status: String,
    pub detail: String,
    pub reference: String,
    pub path: Option<String>,
    pub version: Option<String>,
}
impl Capability {
    fn new(name: &str, status: &str, detail: impl Into<String>, reference: &str) -> Self {
        Self {
            name: name.into(),
            status: status.into(),
            detail: detail.into(),
            reference: reference.into(),
            path: None,
            version: None,
        }
    }
}
const NCU_DOCS: &str = "https://docs.nvidia.com/nsight-compute/NsightComputeCli/";
const NVML_DOCS: &str = "https://developer.nvidia.com/nvidia-management-library-nvml";
const BENCH_DOCS: &str = "https://github.com/ggml-org/llama.cpp/tree/master/tools/llama-bench";
fn first_line(text: &str) -> Option<String> {
    text.trim()
        .lines()
        .next()
        .map(|l| l.trim().chars().take(200).collect::<String>())
        .filter(|l| !l.is_empty())
}
fn clip(text: &str) -> String {
    let text = text.trim();
    if text.chars().count() > 1500 {
        format!("{}…", text.chars().take(1500).collect::<String>())
    } else {
        text.into()
    }
}
/// Locates a tool and, when found, proves it executes with a harmless probe.
async fn tool_row(
    name: &str,
    tool: Tool,
    custom: Option<&str>,
    probe: Option<&[&str]>,
    reference: &str,
) -> Capability {
    let path = match tools::locate(tool, custom) {
        Located::Found(path) => path,
        Located::NotDetected => {
            return Capability::new(
                name,
                "Not detected",
                "Not found on PATH or in a default install location. If it is installed elsewhere, choose its location in Settings. No software is installed automatically.",
                reference,
            )
        }
        Located::PermissionDenied => {
            return Capability::new(
                name,
                "Permission denied",
                "Access denied while checking an executable path. No elevation is attempted.",
                reference,
            )
        }
        Located::Invalid(e) => {
            return Capability::new(
                name,
                "Not detected",
                format!("Configured location rejected: {e}"),
                reference,
            )
        }
    };
    let mut row = Capability::new(
        name,
        "Unverified",
        "Executable found; it has not been run.",
        reference,
    );
    row.path = Some(path.to_string_lossy().into_owned());
    let Some(args) = probe else { return row };
    match tools::probe(&path, args).await {
        Ok(out) if out.succeeded() => {
            row.status = "Supported".into();
            if tool == Tool::Ncu {
                row.version = first_line(&out.stdout);
                row.detail = "Executable runs and reports its version. This does not establish that this GPU, driver and permission set can be profiled.".into();
            } else {
                row.detail = format!(
                    "Executable runs. llama-bench has no version option; each result records its build_commit and build_number. Devices from --list-devices: {}",
                    clip(&out.stdout)
                );
            }
        }
        Ok(out) => {
            row.status = "Unsupported".into();
            row.detail = format!(
                "Executable found but `{}` exited with status {:?}: {}",
                args.join(" "),
                out.status,
                clip(&out.stderr_tail())
            );
        }
        Err(e) => {
            row.status = if e.starts_with("Permission denied") {
                "Permission denied"
            } else {
                "Unsupported"
            }
            .into();
            row.detail = e;
        }
    }
    row
}
pub async fn capabilities(ncu: Option<String>, bench: Option<String>) -> Vec<Capability> {
    let mut result = Vec::new();
    let ncu_row = tool_row(
        "Nsight Compute CLI",
        Tool::Ncu,
        ncu.as_deref(),
        Some(&["--version"]),
        NCU_DOCS,
    )
    .await;
    let ncu_path = ncu_row
        .path
        .clone()
        .filter(|_| ncu_row.status == "Supported");
    result.push(ncu_row);
    result.push(
        tool_row(
            "Nsight Systems CLI",
            Tool::Nsys,
            None,
            None,
            "https://developer.nvidia.com/nsight-systems",
        )
        .await,
    );
    result.push(
        tool_row(
            "llama-bench",
            Tool::LlamaBench,
            bench.as_deref(),
            Some(&["--list-devices"]),
            BENCH_DOCS,
        )
        .await,
    );
    let gpus = tokio::task::spawn_blocking(crate::capture::gpus)
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
    let gpu_name = "NVIDIA GPU and driver";
    result.push(match &gpus {
        Ok(list) if !list.is_empty() => {
            let devices = list
                .iter()
                .map(|g| {
                    format!(
                        "{} · architecture {}",
                        g.name,
                        g.architecture.as_deref().unwrap_or("not reported")
                    )
                })
                .collect::<Vec<_>>()
                .join("; ");
            let mut row = Capability::new(
                gpu_name,
                "Supported",
                format!("{devices}. NVML discovery does not verify profiler support for this architecture."),
                NVML_DOCS,
            );
            row.version = list[0].driver.clone().map(|d| format!("Driver {d}"));
            row
        }
        Ok(_) => Capability::new(
            gpu_name,
            "Not detected",
            "NVML reports no NVIDIA devices.",
            NVML_DOCS,
        ),
        Err(e) if e.to_lowercase().contains("permission") => {
            Capability::new(gpu_name, "Permission denied", e.clone(), NVML_DOCS)
        }
        Err(e) => Capability::new(
            gpu_name,
            "Not detected",
            format!("NVML unavailable: {e}"),
            NVML_DOCS,
        ),
    });
    let sets = "Profiler section sets";
    result.push(match &ncu_path {
        None => Capability::new(
            sets,
            "Unverified",
            "Requires a working Nsight Compute CLI.",
            NCU_DOCS,
        ),
        Some(path) => match tools::probe(std::path::Path::new(path), &["--list-sets"]).await {
            Ok(out) if out.succeeded() => Capability::new(
                sets,
                "Supported",
                format!("Reported by ncu --list-sets: {}", clip(&out.stdout)),
                NCU_DOCS,
            ),
            Ok(out) => Capability::new(
                sets,
                "Unverified",
                format!(
                    "ncu --list-sets exited with status {:?}: {}",
                    out.status,
                    clip(&out.stderr_tail())
                ),
                NCU_DOCS,
            ),
            Err(e) => Capability::new(sets, "Unverified", e, NCU_DOCS),
        },
    });
    for name in [
        "CUDA execution of the workload",
        "Performance-counter permissions",
        "GPU architecture counter support",
    ] {
        result.push(Capability::new(
            name,
            "Unverified",
            "Established only by a completed capture on this device. A failed capture reports the profiler's own explanation; privileges are never elevated and counter restrictions are never bypassed.",
            "https://docs.nvidia.com/nsight-compute/ProfilingGuide/",
        ));
    }
    result
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Counter {
    pub original_name: String,
    pub original_unit: String,
    pub original_value: String,
    pub value: Option<f64>,
    pub unit: String,
    pub category: String,
    pub reason: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Kernel {
    pub id: String,
    pub name: String,
    pub counters: Vec<Counter>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Report {
    pub schema: u32,
    pub kernels: Vec<Kernel>,
    pub warnings: Vec<String>,
}

// RFC4180 quoting including embedded newlines. Logs are accepted only before the header.
fn csv(text: &str) -> Result<Vec<Vec<String>>, String> {
    let mut rows = vec![];
    let mut row = vec![];
    let mut cell = String::new();
    let mut quoted = false;
    let mut closed = false;
    let mut chars = text.trim_start_matches('\u{feff}').chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    cell.push('"');
                } else {
                    quoted = false;
                    closed = true;
                }
            } else {
                cell.push(c);
            }
        } else {
            match c {
                '"' if cell.is_empty() && !closed => quoted = true,
                ',' => {
                    row.push(std::mem::take(&mut cell));
                    closed = false;
                }
                '\n' => {
                    row.push(std::mem::take(&mut cell));
                    rows.push(std::mem::take(&mut row));
                    closed = false;
                }
                '\r' if chars.peek() == Some(&'\n') => {}
                _ if closed || c == '"' => return Err("Invalid CSV quoting".into()),
                _ => cell.push(c),
            }
        }
    }
    if quoted {
        return Err("Unterminated CSV field".into());
    }
    if !cell.is_empty() || !row.is_empty() || closed {
        row.push(cell);
        rows.push(row);
    }
    Ok(rows)
}
fn normalize(name: &str, unit: &str, raw: &str) -> Result<Counter, String> {
    let category = if name == "gpu__time_duration.sum" {
        "duration"
    } else if name.starts_with("dram__") {
        "device_memory"
    } else if name.starts_with("lts__") {
        "l2_cache"
    } else if name.contains("warps_active") {
        "occupancy"
    } else if name.starts_with("sm__") || name.starts_with("smsp__") {
        "computation"
    } else {
        "other"
    };
    let mut counter = Counter {
        original_name: name.into(),
        original_unit: unit.into(),
        original_value: raw.into(),
        value: None,
        unit: unit.into(),
        category: category.into(),
        reason: None,
    };
    if matches!(
        raw.trim(),
        "" | "N/A" | "n/a" | "nan" | "-" | "Not supported"
    ) {
        counter.reason = Some("Counter unavailable in imported report".into());
        return Ok(counter);
    }
    let mut numeric = raw.trim().to_owned();
    if numeric.contains(',') {
        let parts: Vec<_> = numeric.split('.').collect();
        let groups: Vec<_> = parts[0].split(',').collect();
        if parts.len() > 2
            || groups[0].is_empty()
            || groups[0].len() > 3
            || !groups.iter().all(|g| g.bytes().all(|b| b.is_ascii_digit()))
            || !groups.iter().skip(1).all(|g| g.len() == 3)
            || parts
                .get(1)
                .is_some_and(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
        {
            return Err("Ambiguous numeric grouping; export English/base-unit CSV".into());
        }
        numeric = numeric.replace(',', "");
    }
    let value: f64 = numeric
        .parse()
        .map_err(|_| format!("Invalid numeric value for {name}"))?;
    if !value.is_finite() || value < 0.0 {
        return Err(format!("Invalid counter value for {name}"));
    }
    // Never guess locale, percentage semantics or scale.
    let (factor, normalized) = match unit {
        "nsecond" | "ns" => (1e-9, "s"),
        "usecond" | "us" | "µs" => (1e-6, "s"),
        "msecond" | "ms" => (1e-3, "s"),
        "second" | "s" => (1.0, "s"),
        "byte/second" | "B/s" => (1.0, "B/s"),
        "Gbyte/second" => (1e9, "B/s"),
        "Mbyte/second" => (1e6, "B/s"),
        "Kbyte/second" => (1e3, "B/s"),
        "byte" | "bytes" => (1.0, "bytes"),
        "%" | "pct" => (1.0, "%"),
        "inst" | "cycle" | "sector" | "request" | "" => (1.0, unit),
        _ => {
            counter.reason =
                Some("Unsupported unit; original value retained without normalization".into());
            return Ok(counter);
        }
    };
    if !value.is_finite() || value < 0.0 || !(value * factor).is_finite() {
        return Err(format!("Invalid counter value for {name}"));
    }
    counter.value = Some(value * factor);
    counter.unit = normalized.into();
    Ok(counter)
}
pub fn import(text: &str) -> Result<Report, String> {
    if text.len() > 8 * 1024 * 1024 {
        return Err("Report exceeds 8 MiB".into());
    }
    let rows = csv(text)?;
    let header = rows
        .iter()
        .position(|r| r.iter().any(|c| c == "Metric Name") && r.iter().any(|c| c == "Kernel Name"))
        .ok_or("Expected Nsight Compute long-form CSV header")?;
    let columns = &rows[header];
    let col = |name| {
        columns
            .iter()
            .position(|s| s == name)
            .ok_or_else(|| format!("Missing column: {name}"))
    };
    let (id, name, metric, unit, value) = (
        col("ID")?,
        col("Kernel Name")?,
        col("Metric Name")?,
        col("Metric Unit")?,
        col("Metric Value")?,
    );
    let mut kernels: BTreeMap<String, Kernel> = BTreeMap::new();
    let mut seen = BTreeSet::new();
    let mut count = 0;
    for row in rows.iter().skip(header + 1) {
        if row.len() == 1 && row[0].trim().is_empty() {
            continue;
        }
        if row.len() != columns.len() {
            return Err("CSV column count changed".into());
        }
        if row[id].is_empty() || row[name].is_empty() || row[metric].is_empty() {
            return Err("Missing kernel or metric identifier".into());
        }
        let identity = ["Process ID", "Device", "Context", "Stream"]
            .iter()
            .map(|key| {
                columns
                    .iter()
                    .position(|c| c == key)
                    .map(|i| row[i].clone())
                    .unwrap_or_default()
            })
            .chain(std::iter::once(row[id].clone()))
            .collect::<Vec<_>>()
            .join(":");
        if !seen.insert((identity.clone(), row[metric].clone())) {
            return Err("Duplicate launch/metric pair; summary CSV is unsupported".into());
        }
        let kernel = kernels.entry(identity.clone()).or_insert_with(|| Kernel {
            id: identity,
            name: row[name].clone(),
            counters: vec![],
        });
        if kernel.name != row[name] {
            return Err("Conflicting kernel identifiers".into());
        }
        kernel
            .counters
            .push(normalize(&row[metric], &row[unit], &row[value])?);
        count += 1;
        if count > 50000 || kernels.len() > 5000 {
            return Err(
                "Report exceeds 50,000 counters or 5,000 launches; export a smaller selection"
                    .into(),
            );
        }
    }
    if kernels.is_empty() {
        return Err("No kernel measurements found".into());
    }
    Ok(Report { schema: 1, kernels: kernels.into_values().collect(), warnings: vec![
        "Imported Nsight Compute CSV; profiler version and capture timestamp are not established by this format. User metadata is unverified.".into(),
        "Instrumentation/replay timings are not normal inference throughput. Missing counters remain unavailable.".into(),
        "DRAM traffic includes weights, activations, KV cache and temporary buffers; exact weight reads and attention attribution are unavailable.".into(),
        "Kernel names and GGUF quantization alone do not establish arithmetic precision or tensor-core usage.".into(),
    ] })
}

#[cfg(test)]
mod tests {
    use super::*;
    const HEADER: &str = "ID,Kernel Name,Metric Name,Metric Unit,Metric Value\n";
    #[test]
    fn grouped_numbers_and_units_are_explicit() {
        assert_eq!(
            normalize("dram__bytes.sum.per_second", "Gbyte/second", "1,234.5")
                .unwrap()
                .value,
            Some(1234500000000.0)
        );
        assert!(normalize("x", "ns", "1,2").is_err());
        assert!(normalize("x", "unknown", "inf").is_err());
        assert_eq!(
            normalize("x", "unknown", "42").unwrap().original_value,
            "42"
        );
    }
    #[test]
    fn units_missing_and_export() {
        let r = import(&(HEADER.to_owned()+"0,gemm,gpu__time_duration.sum,nsecond,2500\n0,gemm,dram__bytes.sum.per_second,byte/second,N/A\n")).unwrap();
        assert_eq!(r.kernels.len(), 1);
        assert_eq!(r.kernels[0].counters[0].value, Some(0.0000025));
        assert_eq!(r.kernels[0].counters[1].value, None);
        assert_eq!(
            serde_json::from_str::<Report>(&serde_json::to_string(&r).unwrap())
                .unwrap()
                .schema,
            1
        );
    }
    #[test]
    fn invalid_inputs() {
        for s in ["garbage", "ID,Kernel Name\n0,a", "\"unterminated"] {
            assert!(import(s).is_err());
        }
        for v in ["NaN", "inf", "-1", "1e999"] {
            assert!(
                import(&(HEADER.to_owned() + &format!("0,a,gpu__time_duration.sum,ns,{v}")))
                    .is_err()
            );
        }
        assert!(import(&(HEADER.to_owned() + "0,a,x,inst,1\n0,a,x,inst,2")).is_err());
    }
    #[test]
    fn quoted_names_and_unknown_units() {
        let r = import(&(HEADER.to_owned() + "0,\"kernel<int, float>\",x,mystery,3")).unwrap();
        assert_eq!(r.kernels[0].name, "kernel<int, float>");
        assert!(r.kernels[0].counters[0].reason.is_some());
    }
    #[tokio::test]
    async fn capability_statuses_are_explicit() {
        let rows = capabilities(Some("relative/ncu".into()), None).await;
        assert!(rows.iter().all(|c| [
            "Supported",
            "Unsupported",
            "Not installed",
            "Permission denied",
            "Not detected",
            "Unverified"
        ]
        .contains(&c.status.as_str())));
        // A rejected custom path is never reported as an installed tool.
        assert_eq!(rows[0].status, "Not detected");
        assert!(rows[0].path.is_none() && rows[0].version.is_none());
    }
}
