use crate::metrics::Metric;
use nvml_wrapper::{
    enum_wrappers::device::{Clock, PcieUtilCounter, TemperatureSensor},
    Nvml,
};
use serde::Serialize;
use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};

#[derive(Serialize)]
pub struct Gpu {
    pub name: String,
    pub vendor: String,
    pub utilization: Metric,
    pub vram_used: Metric,
    pub vram_total: Metric,
    pub vram_available: Metric,
    pub temperature: Metric,
    pub power: Metric,
    pub core_clock: Metric,
    pub memory_clock: Metric,
    pub power_limit: Metric,
    pub memory_controller: Metric,
    pub pcie_tx: Metric,
    pub pcie_rx: Metric,
}
#[derive(Serialize)]
pub struct InferenceProcess {
    pub pid: u32,
    pub name: String,
    pub cpu_percent: f32,
    pub ram_bytes: u64,
    pub status: String,
    pub gpu_memory: Metric,
}
#[derive(Serialize)]
pub struct Snapshot {
    pub timestamp_ms: u64,
    pub os: String,
    pub arch: String,
    pub cpu_name: String,
    pub logical_cpus: usize,
    pub cpu: Metric,
    pub ram_used: Metric,
    pub ram_available: Metric,
    pub ram_total: Metric,
    pub swap_used: Metric,
    pub swap_total: Metric,
    pub per_core: Vec<Metric>,
    pub processes: Vec<InferenceProcess>,
    pub gpus: Vec<Gpu>,
    pub gpu_status: Option<String>,
    pub adapters: Vec<crate::platform::Adapter>,
    pub adapter_status: Option<String>,
}
pub struct Monitor {
    system: System,
    nvml: Result<Nvml, String>,
    primed: bool,
    inventory: Result<Vec<crate::platform::Adapter>, String>,
    process_gpu: Option<(Instant, ProcessGpu)>,
}
/// Per-process dedicated GPU memory keyed by PID, with the source that
/// reported it, or the reason no reliable per-process source exists.
type ProcessGpu = Result<(HashMap<u32, u64>, &'static str), String>;

fn nvml_process_memory(nvml: &Nvml) -> Option<HashMap<u32, u64>> {
    use nvml_wrapper::enums::device::UsedGpuMemory;
    let mut map = HashMap::new();
    for index in 0..nvml.device_count().ok()? {
        let Ok(device) = nvml.device_by_index(index) else {
            continue;
        };
        let processes = device
            .running_compute_processes()
            .into_iter()
            .chain(device.running_graphics_processes())
            .flatten();
        for process in processes {
            // Under WDDM the driver reports this as unavailable; it is skipped, never zeroed.
            if let UsedGpuMemory::Used(bytes) = process.used_gpu_memory {
                *map.entry(process.pid).or_insert(0) += bytes;
            }
        }
    }
    (!map.is_empty()).then_some(map)
}

/// Parses `pid_<pid>_luid_...` instance names from the Windows GPU counters.
pub fn pid_from_instance(name: &str) -> Option<u32> {
    name.strip_prefix("pid_")?.split('_').next()?.parse().ok()
}

fn process_gpu(nvml: Option<&Nvml>) -> ProcessGpu {
    if let Some(map) = nvml.and_then(nvml_process_memory) {
        return Ok((
            map,
            "NVML process accounting · per process · dedicated GPU memory",
        ));
    }
    crate::platform::process_gpu_memory().map(|rows| {
        let mut map = HashMap::new();
        for (instance, bytes) in rows {
            if let Some(pid) = pid_from_instance(&instance) {
                *map.entry(pid).or_insert(0) += bytes;
            }
        }
        (
            map,
            "Windows GPU performance counters · per process · dedicated GPU memory, all adapters",
        )
    })
}
impl Monitor {
    pub fn new() -> Self {
        let mut system = System::new();
        system.refresh_cpu_usage();
        system.refresh_memory();
        Self { system, nvml: Nvml::init().map_err(|e| format!("NVML unavailable: {e}. Install a supported NVIDIA driver; non-NVIDIA GPU telemetry is unavailable in Phase 1.")), primed: false, inventory: crate::platform::adapters(), process_gpu: None }
    }
    pub fn sample(&mut self) -> Snapshot {
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        let cpu = if self.primed {
            Metric::measured(
                self.system.global_cpu_usage() as f64,
                "%",
                "sysinfo · system-wide",
            )
        } else {
            Metric::unavailable("%", "sysinfo", "Waiting for a second CPU sample")
        };
        self.primed = true;
        let mut gpus = vec![];
        let mut gpu_status = None;
        match &self.nvml {
            Err(e) => gpu_status = Some(e.clone()),
            Ok(nvml) => match nvml.device_count() {
                Err(e) => gpu_status = Some(format!("NVML device enumeration failed: {e}")),
                Ok(count) => {
                    if count == 0 {
                        gpu_status = Some("No NVIDIA devices detected. Non-NVIDIA GPU telemetry is unavailable in Phase 1.".into());
                    }
                    for index in 0..count {
                        match nvml.device_by_index(index) {
                            Err(e) => {
                                gpu_status = Some(format!("GPU {index} could not be read: {e}"))
                            }
                            Ok(d) => {
                                let memory = d.memory_info();
                                let memory_metric = |field: &str| match &memory {
                                    Ok(m) => Metric::measured(
                                        match field {
                                            "used" => m.used,
                                            "total" => m.total,
                                            _ => m.free,
                                        } as f64,
                                        "bytes",
                                        "NVML · system-wide",
                                    ),
                                    Err(e) => Metric::unavailable("bytes", "NVML", e.to_string()),
                                };
                                gpus.push(Gpu {
                                    name: d
                                        .name()
                                        .unwrap_or_else(|_| format!("NVIDIA GPU {index}")),
                                    vendor: "NVIDIA".into(),
                                    utilization: nv_metric(
                                        d.utilization_rates().map(|v| v.gpu as f64),
                                        "%",
                                    ),
                                    vram_used: memory_metric("used"),
                                    vram_total: memory_metric("total"),
                                    vram_available: memory_metric("free"),
                                    temperature: nv_metric(
                                        d.temperature(TemperatureSensor::Gpu).map(|v| v as f64),
                                        "°C",
                                    ),
                                    power: nv_metric(
                                        d.power_usage().map(|v| v as f64 / 1000.0),
                                        "W",
                                    ),
                                    pcie_tx: nv_metric(
                                        d.pcie_throughput(PcieUtilCounter::Send).map(|v| v as f64),
                                        "KB/s",
                                    ),
                                    pcie_rx: nv_metric(
                                        d.pcie_throughput(PcieUtilCounter::Receive)
                                            .map(|v| v as f64),
                                        "KB/s",
                                    ),
                                    memory_clock: nv_metric(
                                        d.clock_info(Clock::Memory).map(|v| v as f64),
                                        "MHz",
                                    ),
                                    power_limit: nv_metric(
                                        d.power_management_limit().map(|v| v as f64 / 1000.0),
                                        "W",
                                    ),
                                    memory_controller: nv_metric(
                                        d.utilization_rates().map(|v| v.memory as f64),
                                        "%",
                                    ),
                                    core_clock: nv_metric(
                                        d.clock_info(Clock::Graphics).map(|v| v as f64),
                                        "MHz",
                                    ),
                                });
                            }
                        }
                    }
                }
            },
        }
        const NAMES: [&str; 6] = [
            "ollama",
            "llama-server",
            "llama-cli",
            "llama.cpp",
            "lm studio",
            "lm-studio",
        ];
        let inference: Vec<(u32, String)> = self
            .system
            .processes()
            .iter()
            .filter_map(|(pid, p)| {
                let name = p.name().to_string_lossy().into_owned();
                let lower = name.to_lowercase();
                NAMES
                    .iter()
                    .any(|n| lower.contains(n))
                    .then(|| (pid.as_u32(), name))
            })
            .collect();
        // Queried only while inference processes exist, at most every three seconds.
        if inference.is_empty() {
            self.process_gpu = None;
        } else if self
            .process_gpu
            .as_ref()
            .is_none_or(|(at, _)| at.elapsed() >= Duration::from_secs(3))
        {
            self.process_gpu = Some((Instant::now(), process_gpu(self.nvml.as_ref().ok())));
        }
        let gpu_memory = |pid: u32| match self.process_gpu.as_ref().map(|(_, r)| r) {
            Some(Ok((map, source))) => match map.get(&pid) {
                Some(bytes) => Metric::measured(*bytes as f64, "bytes", source),
                None => Metric::unavailable(
                    "bytes",
                    source,
                    "No GPU memory instance is reported for this process",
                ),
            },
            Some(Err(reason)) => {
                Metric::unavailable("bytes", "Per-process GPU accounting", reason.clone())
            }
            None => Metric::unavailable("bytes", "Per-process GPU accounting", "Not sampled"),
        };
        let processes = inference
            .into_iter()
            .filter_map(|(pid, name)| {
                let p = self.system.process(sysinfo::Pid::from_u32(pid))?;
                Some(InferenceProcess {
                    pid,
                    name,
                    cpu_percent: p.cpu_usage(),
                    ram_bytes: p.memory(),
                    status: format!("{:?}", p.status()),
                    gpu_memory: gpu_memory(pid),
                })
            })
            .collect();
        Snapshot {
            timestamp_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            os: System::long_os_version().unwrap_or_else(|| std::env::consts::OS.into()),
            arch: std::env::consts::ARCH.into(),
            cpu_name: self
                .system
                .cpus()
                .first()
                .map(|c| c.brand().to_string())
                .unwrap_or_else(|| "Unknown CPU".into()),
            logical_cpus: self.system.cpus().len(),
            cpu: cpu.clone(),
            ram_used: Metric::measured(
                self.system.used_memory() as f64,
                "bytes",
                "sysinfo · system-wide",
            ),
            ram_available: Metric::measured(
                self.system.available_memory() as f64,
                "bytes",
                "sysinfo · system-wide",
            ),
            ram_total: Metric::measured(
                self.system.total_memory() as f64,
                "bytes",
                "sysinfo · system-wide",
            ),
            swap_used: Metric::measured(
                self.system.used_swap() as f64,
                "bytes",
                "sysinfo system-wide",
            ),
            swap_total: Metric::measured(
                self.system.total_swap() as f64,
                "bytes",
                "sysinfo system-wide",
            ),
            per_core: self
                .system
                .cpus()
                .iter()
                .map(|c| {
                    if cpu.value.is_some() {
                        Metric::measured(c.cpu_usage() as f64, "%", "sysinfo logical CPU")
                    } else {
                        Metric::unavailable("%", "sysinfo", "Waiting for CPU interval")
                    }
                })
                .collect(),
            processes,
            gpus,
            gpu_status,
            adapters: self.inventory.as_ref().cloned().unwrap_or_default(),
            adapter_status: self.inventory.as_ref().err().cloned(),
        }
    }
}
fn nv_metric(result: Result<f64, nvml_wrapper::error::NvmlError>, unit: &str) -> Metric {
    match result {
        Ok(v) => Metric::measured(v, unit, "NVML · system-wide"),
        Err(e) => Metric::unavailable(unit, "NVML", e.to_string()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unsupported_counter_remains_unavailable() {
        let m = nv_metric(Err(nvml_wrapper::error::NvmlError::NotSupported), "KB/s");
        assert!(m.value.is_none());
        assert!(m.reason.is_some());
    }
    #[test]
    fn process_instances_map_to_pids_without_guessing() {
        assert_eq!(
            pid_from_instance("pid_22272_luid_0x00000000_0x0000FF8C_phys_0"),
            Some(22272)
        );
        assert_eq!(pid_from_instance("luid_0x0_phys_0"), None);
        assert_eq!(pid_from_instance("pid_x_luid"), None);
    }
    #[test]
    fn process_attribution_never_uses_device_totals() {
        let mut m = Monitor::new();
        let s = m.sample();
        let total: f64 = s.gpus.iter().filter_map(|g| g.vram_used.value).sum();
        for p in &s.processes {
            // Either a per-process source reported a value, or it is explicitly unavailable.
            match p.gpu_memory.value {
                Some(v) => {
                    assert!(p.gpu_memory.source.contains("per process"));
                    // A device-wide total is never substituted for a process value.
                    assert!(!p.gpu_memory.source.contains("system-wide"));
                    assert!(v >= 0.0 && total >= 0.0);
                }
                None => assert!(p.gpu_memory.reason.is_some()),
            }
        }
    }
    #[test]
    fn absent_nvml_keeps_cpu_and_ram_available() {
        let mut m = Monitor::new();
        m.nvml = Err("NVML not installed".into());
        let s = m.sample();
        assert!(s.gpus.is_empty());
        assert_eq!(s.gpu_status.as_deref(), Some("NVML not installed"));
        assert!(s.ram_total.value.unwrap() > 0.0);
        assert!(serde_json::to_value(s).unwrap()["ram_used"]["value"].is_number());
    }
}
