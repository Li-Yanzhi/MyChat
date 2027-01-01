use super::*;
use std::{
    collections::VecDeque,
    fs::File,
    io::{ErrorKind, Read},
    sync::atomic::{AtomicBool, Ordering},
};

const MAX_SAMPLES: usize = 1440;
const HISTORY_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(super) struct History {
    last_sample: Option<Instant>,
    samples: VecDeque<(OffsetDateTime, Arc<Value>)>,
    requests: u64,
    errors: u64,
    last_errors: u64,
    writer: Option<tokio::task::JoinHandle<()>>,
    unavailable: Arc<AtomicBool>,
}

impl History {
    pub(super) fn list(&self) -> Value {
        Value::Array(
            self.samples
                .iter()
                .map(|(_, sample)| sample.as_ref().clone())
                .collect(),
        )
    }

    fn load(&mut self, path: &Path, cutoff: OffsetDateTime) -> anyhow::Result<()> {
        let file = match File::open(path) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            other => other?,
        };
        let mut bytes = Vec::new();
        file.take(2 << 20).read_to_end(&mut bytes)?;
        let samples: Vec<Value> = serde_json::from_slice(&bytes)?;
        for sample in samples {
            if let Ok(stamp) = OffsetDateTime::parse(s(&sample, "sampledAt"), &Rfc3339)
                && stamp > cutoff
                && sample["alerts"].is_array()
            {
                self.samples.push_back((stamp, Arc::new(sample)));
            }
        }
        Ok(())
    }

    fn persist(&mut self, path: PathBuf) {
        if self.writer.as_ref().is_some_and(|task| !task.is_finished()) {
            self.unavailable.store(true, Ordering::Relaxed);
            return;
        }
        // Do not serialize or fsync the history while holding the global application lock.
        let samples: Vec<_> = self
            .samples
            .iter()
            .map(|(_, sample)| Arc::clone(sample))
            .collect();
        let unavailable = self.unavailable.clone();
        self.writer = Some(tokio::task::spawn_blocking(move || {
            let refs: Vec<_> = samples.iter().map(Arc::as_ref).collect();
            let result = serde_json::to_vec(&refs)
                .map_err(anyhow::Error::from)
                .and_then(|bytes| storage::replace_file(&path, &bytes));
            unavailable.store(result.is_err(), Ordering::Relaxed);
            if let Err(error) = result {
                eprintln!("无法写入资源监控历史: {error}");
            }
        }));
    }
}

impl App {
    pub(super) fn alerts(&self, runtime: &Value) -> Vec<String> {
        let mut alerts = vec![];
        let history = &self.ops.history;
        let settings = self.settings();
        let cpu = settings["cpuAlertPercent"].as_i64().unwrap();
        let free = settings["diskFreeAlertPercent"].as_i64().unwrap();
        if self.writes_stopped {
            alerts.push("数据库写入已停止".to_owned());
        }
        if history.unavailable.load(Ordering::Relaxed) {
            alerts.push("监控历史写入失败".to_owned());
        }
        if runtime["cpuPercent"].as_f64().unwrap_or_default() >= cpu as f64 {
            alerts.push(format!("进程 CPU 已达 {cpu}%"));
        }
        let memory = self.ops.system.total_memory();
        if memory > 0
            && runtime["workingSetBytes"].as_f64().unwrap_or_default() >= memory as f64 * 0.9
        {
            alerts.push("进程内存已达可用容量的 90%".to_owned());
        }
        match (
            runtime["diskAvailableBytes"].as_f64(),
            runtime["diskTotalBytes"].as_f64(),
        ) {
            (Some(available), Some(total)) if total > 0.0 => {
                if available * 100.0 <= total * free as f64 {
                    alerts.push(format!("数据卷可用空间不超过 {free}%"));
                }
            }
            _ => alerts.push("无法读取数据卷容量".to_owned()),
        }
        if history.last_errors >= 5 && !self.maintenance() {
            alerts.push(format!(
                "上个采样周期有 {} 次 HTTP 5xx",
                history.last_errors
            ));
        }
        alerts
    }

    pub(crate) fn sample_resources(&mut self) {
        if self.ops.admins.is_empty()
            || self
                .ops
                .history
                .last_sample
                .is_some_and(|t| t.elapsed() < HISTORY_INTERVAL)
        {
            return;
        }
        let path = self.storage.dir.join("resource-history.json");
        let stamp = OffsetDateTime::now_utc();
        let cutoff = stamp - time::Duration::days(1);
        let history = &mut self.ops.history;
        if history.last_sample.is_none()
            && let Err(error) = history.load(&path, cutoff)
        {
            eprintln!("无法恢复资源监控历史: {error}");
        }
        history.last_sample = Some(Instant::now());
        history.last_errors = self.ops.traffic.errors - history.errors;
        history.errors = self.ops.traffic.errors;
        let requests = self.ops.traffic.completed - history.requests;
        history.requests = self.ops.traffic.completed;
        self.ops.system.refresh_memory();
        let runtime = self.ops.runtime(&self.storage.dir);
        let alerts = self.alerts(&runtime);
        let history = &mut self.ops.history;
        for alert in &alerts {
            if !history
                .samples
                .back()
                .is_some_and(|(_, prev)| arr(&prev["alerts"]).iter().any(|a| a == alert))
            {
                eprintln!("服务器告警：{alert}");
            }
        }
        let mut sample = json!({
            "sampledAt":stamp.format(&Rfc3339).unwrap(),"cpuPercent":runtime["cpuPercent"],
            "workingSetBytes":runtime["workingSetBytes"],"requests":requests,
            "serverErrors":history.last_errors,"alerts":alerts
        });
        for field in ["diskAvailableBytes", "diskTotalBytes"] {
            if !runtime[field].is_null() {
                sample[field] = runtime[field].clone();
            }
        }
        history.samples.push_back((stamp, Arc::new(sample)));
        while history.samples.len() > MAX_SAMPLES
            || history
                .samples
                .front()
                .is_some_and(|(timestamp, _)| *timestamp <= cutoff)
        {
            history.samples.pop_front();
        }
        history.persist(path);
    }
}
