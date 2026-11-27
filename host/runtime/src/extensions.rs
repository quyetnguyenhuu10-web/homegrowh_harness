//! Direct HTTP extensions: only process locations and child ownership.
use crate::error::{HhError, HostResult, combined, fault, system};
use futures_util::future::join_all;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, BufReader},
    process::{Child, Command},
    sync::{Mutex, oneshot, watch},
    time::timeout,
};
use url::Url;

#[derive(Clone)]
pub struct Config {
    pub root: PathBuf,
    pub node: PathBuf,
    pub runtime_config: PathBuf,
}
pub struct Extensions {
    config: Config,
    descriptors: BTreeMap<String, Descriptor>,
    children: BTreeMap<String, Mutex<Option<Process>>>,
    client: reqwest::Client,
}
struct Process {
    origin: Url,
    stop: Option<oneshot::Sender<()>>,
    exited: watch::Receiver<Option<HostResult<()>>>,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Descriptor {
    id: String,
    entry: String,
    endpoints: Endpoints,
    #[serde(default)]
    operations: BTreeMap<String, Operation>,
    #[serde(skip)]
    directory: String,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Endpoints {
    info: String,
    open: String,
    close: String,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Operation {
    method: String,
    path: String,
}
fn endpoint_path(value: &str) -> bool {
    value.starts_with('/') && value.len() > 1 && value.len() <= 256
        && value[1..].split('/').all(|segment| !segment.is_empty()
            && segment != "." && segment != ".."
            && segment.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.')))
}
fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 80 && value.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
impl Descriptor {
    fn parse(text: &str, expected: &str) -> HostResult<Self> {
        let value: Self = toml::from_str(text)
            .map_err(|_| problem("extension_config", format!("Invalid endpoint declaration for {expected}")))?;
        if value.id != expected || value.entry != "direct-entry.mjs"
            || ![&value.endpoints.info, &value.endpoints.open, &value.endpoints.close].iter().all(|path| endpoint_path(path))
            || value.endpoints.info == value.endpoints.open || value.endpoints.info == value.endpoints.close
            || value.endpoints.open == value.endpoints.close
            || value.operations.iter().any(|(name, op)| !identifier(name)
                || matches!(name.as_str(), "info" | "open" | "close")
                || !matches!(op.method.as_str(), "GET" | "POST") || !endpoint_path(&op.path)
                || [&value.endpoints.info, &value.endpoints.open, &value.endpoints.close].contains(&&op.path))
        {
            return Err(problem("extension_config", format!("Invalid local route declaration for {expected}")));
        }
        Ok(value)
    }
    fn load(root: &std::path::Path, id: &str, dir: &str) -> HostResult<Self> {
        let plugins = std::fs::canonicalize(root.join("plugins")).map_err(|e| io_error("extension_config", e))?;
        let package = std::fs::canonicalize(plugins.join(dir)).map_err(|e| io_error("extension_config", e))?;
        let path = std::fs::canonicalize(package.join("extension.toml")).map_err(|e| io_error("extension_config", e))?;
        if !package.starts_with(&plugins) || package == plugins || !path.starts_with(&package) {
            return Err(problem("extension_config", "Extension declaration escapes package"));
        }
        let bytes = std::fs::read(path).map_err(|e| io_error("extension_config", e))?;
        if bytes.len() > 32768 { return Err(problem("extension_config", "Extension declaration exceeds limit")); }
        let text = std::str::from_utf8(&bytes).map_err(|_| problem("extension_config", "Invalid UTF-8 declaration"))?;
        let mut descriptor=Self::parse(text, id)?;
        descriptor.directory=dir.to_owned();
        Ok(descriptor)
    }
}
fn problem(op: &str, msg: impl Into<String>) -> HhError {
    fault(op, msg, vec![])
}
fn io_error(op: &str, e: std::io::Error) -> HhError {
    system(op, e, Value::Null)
}
fn process_error(msg: impl Into<String>) -> HhError {
    problem("extension_process", msg)
}
fn local_url(s: &str) -> HostResult<Url> {
    let url = Url::parse(s).map_err(|e| problem("extension_http", e.to_string()))?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(problem(
            "extension_http",
            "Expected explicit loopback HTTP URL",
        ));
    }
    Ok(url)
}
impl Process {
    async fn start(config: &Config, id: &str, descriptor: &Descriptor) -> HostResult<Self> {
        let package = config.root.join("plugins").join(&descriptor.directory);
        let entry = package.join(&descriptor.entry);
        // Relative script path avoids Windows verbatim path issues in Node.
        let mut command = Command::new(&config.node);
        command
            .arg(&descriptor.entry)
            .current_dir(&package)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        for name in [
            "PATH",
            "PATHEXT",
            "SYSTEMROOT",
            "WINDIR",
            "SYSTEMDRIVE",
            "TEMP",
            "TMP",
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "PROGRAMDATA",
            "PROGRAMFILES",
            "PROGRAMFILES(X86)",
            "LANG",
            "LC_ALL",
            "HH_EXECUTABLE_DIR",
        ] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        if matches!(id, "codex-gateway" | "antigravity" | "native-mcp") {
            command.env("HH_RUNTIME_CONFIG_PATH", &config.runtime_config);
        }
        if matches!(id, "codex-gateway" | "antigravity") {
            for key in ["HH_VENDOR_URL", "HH_VENDOR_CONTROL_GRANT", "HH_VENDOR_FRONTEND_ORIGIN"] {
                if let Some(v) = std::env::var_os(key) {
                    command.env(key, v);
                }
            }
            let key=if id=="codex-gateway" {"HH_CODEX_FRONTEND_GRANT"} else {"HH_ANTIGRAVITY_FRONTEND_GRANT"};
            if let Some(v)=std::env::var_os(key){command.env("HH_VENDOR_FRONTEND_GRANT",v);}
        }
        if !entry.is_file() {
            return Err(fault(
                "extension_process",
                "Extension entry missing",
                vec![json!({"id":id,"path":entry})],
            ));
        }
        let mut tree = process_tree::Tree::prepare(&mut command)?;
        let mut child = command
            .spawn()
            .map_err(|e| system("extension_spawn", e, json!({"id":id,"entry":entry})))?;
        if let Err(error) = tree.attach(&child) {
            let cleanup = reap(&mut child, &mut tree).await;
            return Err(match cleanup {
                Ok(()) => error,
                Err(c) => combined(
                    "extension_spawn",
                    "Spawn and cleanup failed",
                    vec![error, c],
                ),
            });
        }
        let mut stdout = BufReader::new(child.stdout.take().expect("piped stdout"));
        let startup = async {
            let mut bytes = Vec::new();
            // Only the first bounded readiness line is interpreted; subsequent stdout is drained.
            loop {
                let b = stdout
                    .read_u8()
                    .await
                    .map_err(|e| io_error("extension_ready", e))?;
                if b == b'\n' {
                    break;
                }
                if bytes.len() >= 4096 {
                    return Err(process_error("Extension ready line too long"));
                }
                bytes.push(b);
            }
            let value: Value = serde_json::from_slice(&bytes)
                .map_err(|e| problem("extension_ready", e.to_string()))?;
            let origin = local_url(
                value["origin"]
                    .as_str()
                    .ok_or_else(|| process_error("Missing extension ready origin"))?,
            )?;
            if value.as_object().is_none_or(|v| v.len() != 1)
                || origin.path() != "/"
                || origin.query().is_some()
            {
                return Err(process_error("Invalid ready origin"));
            }
            Ok(origin)
        };
        let origin = match timeout(Duration::from_secs(30), startup).await {
            Ok(Ok(url)) => url,
            result => {
                let error = match result {
                    Ok(Err(e)) => e,
                    _ => process_error("Extension startup timed out"),
                };
                return Err(match reap(&mut child, &mut tree).await {
                    Ok(()) => error,
                    Err(e) => combined(
                        "extension_spawn",
                        "Startup and cleanup failed",
                        vec![error, e],
                    ),
                });
            }
        };
        // Tokio Child::wait closes its own stdin; keep the actual pipe outside
        // Child so normal waiting cannot accidentally signal application EOF.
        let stdin = child.stdin.take().expect("piped stdin");
        let (stop, stop_rx) = oneshot::channel();
        let (done, exited) = watch::channel(None);
        tokio::spawn(async move {
            let mut drain = tokio::spawn(async move {
                let _ = tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await;
            });
            tokio::select! {
                _=child.wait()=>{},
                _=stop_rx=>{
                    // EOF is a lifecycle signal only, never a request channel.
                    drop(stdin);
                    let _=timeout(Duration::from_secs(3),child.wait()).await;
                }
            }
            let result = reap(&mut child, &mut tree).await;
            if timeout(Duration::from_secs(1), &mut drain).await.is_err() {
                drain.abort();
            }
            done.send_replace(Some(result));
        });
        Ok(Self {
            origin,
            stop: Some(stop),
            exited,
        })
    }
    fn running(&self) -> bool {
        self.exited.borrow().is_none()
    }
    async fn close(&mut self) -> HostResult<()> {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        loop {
            if let Some(result) = self.exited.borrow_and_update().clone() {
                return result;
            }
            self.exited
                .changed()
                .await
                .map_err(|_| process_error("Process wait owner lost"))?;
        }
    }
}
impl Extensions {
    pub fn new(config: Config) -> HostResult<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| problem("extension_http", e.to_string()))?;
        // Every application declares its routes locally. No centralized
        // extension list or hard-coded ID-to-directory table is required.
        let mut descriptors=BTreeMap::new();
        for item in std::fs::read_dir(config.root.join("plugins")).map_err(|e|io_error("extension_config",e))? {
            let item=item.map_err(|e|io_error("extension_config",e))?;
            if !item.file_type().map_err(|e|io_error("extension_config",e))?.is_dir() || !item.path().join("extension.toml").is_file(){continue;}
            let dir=item.file_name().into_string().map_err(|_|problem("extension_config","Invalid extension directory"))?;
            let id=dir.replace('_',"-");
            if !identifier(&dir)||!dir.bytes().next().is_some_and(|c|c.is_ascii_lowercase()) {
                return Err(problem("extension_config","Invalid extension directory"));
            }
            let descriptor=Descriptor::load(&config.root,&id,&dir)?;
            if descriptors.insert(id,descriptor).is_some(){return Err(problem("extension_config","Duplicate extension identity"));}
        }
        if descriptors.is_empty(){return Err(problem("extension_config","No declared extensions"));}
        let children=descriptors.keys().map(|id|(id.clone(),Mutex::new(None))).collect();
        Ok(Self {
            config,
            descriptors,
            children,
            client,
        })
    }
    pub fn ids(&self) -> impl Iterator<Item=&str> { self.descriptors.keys().map(String::as_str) }
    pub fn directory(&self,id:&str)->HostResult<&str>{
        self.descriptors.get(id).map(|d|d.directory.as_str()).ok_or_else(||process_error("Unknown extension process"))
    }
    pub fn operation_names(&self,id:&str)->Vec<&str>{
        self.descriptors.get(id).map(|d|d.operations.keys().map(String::as_str).collect()).unwrap_or_default()
    }
    pub async fn start(&self, id: &str) -> HostResult<()> {
        let mut slot = self
            .children
            .get(id)
            .ok_or_else(|| process_error("Unknown extension process"))?
            .lock()
            .await;
        if let Some(p) = slot.as_mut() {
            if p.running() {
                return Ok(());
            }
            p.close().await?;
        }
        *slot = Some(Process::start(&self.config, id, &self.descriptors[id]).await?);
        Ok(())
    }
    pub async fn start_all(&self) -> HostResult<()> {
        let results = join_all(self.ids().map(|id| self.start(id))).await;
        let errors = results
            .into_iter()
            .filter_map(Result::err)
            .collect::<Vec<_>>();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(combined(
                "extension_start",
                "Extension startup failed",
                errors,
            ))
        }
    }
    pub async fn stop(&self, id: &str) -> HostResult<()> {
        let mut slot = self
            .children
            .get(id)
            .ok_or_else(|| process_error("Unknown extension process"))?
            .lock()
            .await;
        if let Some(p) = slot.as_mut() {
            p.close().await?;
        }
        *slot = None;
        Ok(())
    }
    pub async fn shutdown(&self) -> HostResult<()> {
        let errors = join_all(self.ids().map(|id| self.stop(id)))
            .await
            .into_iter()
            .filter_map(Result::err)
            .collect::<Vec<_>>();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(combined(
                "extension_shutdown",
                "Child shutdown failed",
                errors,
            ))
        }
    }
    async fn request(&self, origin: &Url, path: &str, input: Option<Value>) -> HostResult<Value> {
        if !endpoint_path(path) { return Err(problem("extension_http", "Invalid declared endpoint path")); }
        let url = origin
            .join(path)
            .map_err(|e| problem("extension_http", e.to_string()))?;
        if url.origin() != origin.origin() { return Err(problem("extension_http", "Endpoint escaped child origin")); }
        let response = if let Some(body) = input {
            self.client.post(url).json(&body)
        } else {
            self.client.get(url)
        }
        .send()
        .await
        .map_err(|e| problem("extension_http", e.to_string()))?;
        let status = response.status();
        let mut response = response;
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| problem("extension_http", e.to_string()))?
        {
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return Err(problem(
                    "extension_http",
                    "Extension response exceeds limit",
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value =
            serde_json::from_slice(&bytes).map_err(|e| problem("extension_http", e.to_string()))?;
        if !status.is_success() {
            if let Ok(error) = serde_json::from_value::<HhError>(
                value.get("error").cloned().unwrap_or(value.clone()),
            ) {
                return Err(error);
            }
            return Err(fault(
                "extension_http",
                value
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Extension HTTP failure"),
                vec![json!({"status":status.as_u16(),"route":path})],
            ));
        }
        Ok(value)
    }
    pub async fn list(&self) -> HostResult<Value> {
        self.list_metadata(false).await
    }
    // The catalog needs the original app description and version as well as
    // its title/icon. Do not leak arbitrary app fields into the public list.
    pub async fn list_metadata(&self, catalog: bool) -> HostResult<Value> {
        let results = join_all(self.children.iter().map(|(id, slot)| async move {
            let slot = slot.lock().await;
            let Some(p) = slot.as_ref().filter(|p| p.running()) else {
                return Ok(None);
            };
            let info = self.request(&p.origin, &self.descriptors[id].endpoints.info, None).await?;
            let title = info["title"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| process_error("Extension /info missing title"))?;
            let icon = info["icon"]
                .as_str()
                .ok_or_else(|| process_error("Extension /info missing icon"))?;
            if local_url(icon)?.origin() != p.origin.origin() { return Err(process_error("Icon escaped child origin")); }
            let mut entry=json!({"id":id,"title":title,"icon":icon});
            if catalog {
                for (key,limit) in [("version",128),("description",4096)] {
                    if let Some(value)=info[key].as_str().filter(|v|!v.is_empty()&&v.len()<=limit){
                        entry[key]=json!(value);
                    }
                }
            }
            Ok::<_, HhError>(Some(entry))
        }))
        .await;
        let mut list = Vec::new();
        for result in results {
            if let Some(info) = result? {
                list.push(info);
            }
        }
        Ok(json!(list))
    }
    pub async fn open(&self, mut input: Value) -> HostResult<Value> {
        let id = input
            .as_object_mut()
            .and_then(|o| o.remove("id"))
            .and_then(|v| v.as_str().map(str::to_owned))
            .ok_or_else(|| process_error("Missing extension id"))?;
        let slot = self
            .children
            .get(&id)
            .ok_or_else(|| process_error("Unknown extension process"))?
            .lock()
            .await;
        let p = slot
            .as_ref()
            .filter(|p| p.running())
            .ok_or_else(|| process_error("Extension process is not running"))?;
        let result = self.request(&p.origin, &self.descriptors[&id].endpoints.open, Some(input)).await?;
        let url = result["url"]
            .as_str()
            .ok_or_else(|| process_error("Extension /open missing URL"))?;
        local_url(url)?;
        let page = result["pageId"].as_str().filter(|id| identifier(id))
            .ok_or_else(|| process_error("Extension open missing pageId"))?;
        Ok(json!({"url":url,"pageId":page}))
    }
    pub async fn close_page(&self, input: Value) -> HostResult<Value> {
        let id = input["id"].as_str().ok_or_else(|| process_error("Missing extension id"))?;
        let page = input["pageId"].as_str().filter(|s| identifier(s)).ok_or_else(|| process_error("Missing pageId"))?;
        if input.as_object().is_none_or(|o| o.len() != 2) { return Err(process_error("Invalid close request")); }
        let slot = self.children.get(id).ok_or_else(|| process_error("Unknown extension process"))?.lock().await;
        let p = slot.as_ref().filter(|p| p.running()).ok_or_else(|| process_error("Extension process is not running"))?;
        self.request(&p.origin, &self.descriptors[id].endpoints.close, Some(json!({"pageId":page}))).await
    }
    pub async fn operation(&self, input: Value) -> HostResult<Value> {
        if input.as_object().is_none_or(|o| o.len() != 3) { return Err(process_error("Invalid endpoint request")); }
        let id = input["id"].as_str().ok_or_else(|| process_error("Missing extension id"))?;
        let name = input["endpoint"].as_str().ok_or_else(|| process_error("Missing endpoint name"))?;
        let operation = self.descriptors.get(id).and_then(|d| d.operations.get(name))
            .ok_or_else(|| problem("extension_http", "Endpoint is not declared by extension"))?;
        let body = if operation.method == "GET" {
            if !input["input"].is_null() && input["input"].as_object().is_none_or(|o| !o.is_empty()) {
                return Err(process_error("GET endpoint does not accept a body"));
            }
            None
        } else {
            if !input["input"].is_object() { return Err(process_error("POST endpoint requires an object")); }
            Some(input["input"].clone())
        };
        let slot = self.children.get(id).ok_or_else(|| process_error("Unknown extension process"))?.lock().await;
        let p = slot.as_ref().filter(|p| p.running()).ok_or_else(|| process_error("Extension process is not running"))?;
        self.request(&p.origin, &operation.path, body).await
    }
    // Explicit provider business endpoint. Not exposed as a generic manager RPC.
    pub(crate) async fn provider_models(&self, id: &str) -> HostResult<Value> {
        if !matches!(id, "codex-gateway" | "antigravity") {
            return Err(process_error("Unknown model provider"));
        }
        self.operation(json!({"id":id,"endpoint":"models","input":null})).await
    }
}

async fn reap(child: &mut Child, tree: &mut process_tree::Tree) -> HostResult<()> {
    let mut failures = Vec::new();
    if let Err(e) = tree.terminate() {
        failures.push(e);
    }
    match child.try_wait() {
        Ok(Some(_)) => {}
        Ok(None) => {
            if let Err(e) = child.start_kill() {
                failures.push(io_error("direct_process_kill", e));
            }
        }
        Err(e) => failures.push(io_error("direct_process_wait", e)),
    }
    // A deadline prevents a failed OS termination from trapping the runtime.
    match timeout(Duration::from_secs(10), child.wait()).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => failures.push(io_error("direct_process_wait", e)),
        Err(_) => failures.push(problem(
            "direct_process_wait",
            "Direct process reap timed out",
        )),
    }
    if let Err(e) = tree.confirm_empty() {
        failures.push(e);
    }
    match failures.len() {
        0 => Ok(()),
        1 => Err(failures.remove(0)),
        _ => Err(combined(
            "direct_process_cleanup",
            "Direct process cleanup failed",
            failures,
        )),
    }
}

// The Windows root is created suspended, assigned to a non-inheritable job
// with KILL_ON_JOB_CLOSE and no breakaway flags, then exactly its initial
// thread is resumed. This avoids the spawn-before-assignment descendant race.
#[cfg(windows)]
mod process_tree {
    use super::*;
    use std::ffi::c_void;
    type Handle = *mut c_void;
    #[repr(C)]
    struct BasicLimits {
        per_process_time: i64,
        per_job_time: i64,
        flags: u32,
        minimum_working_set: usize,
        maximum_working_set: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }
    #[repr(C)]
    struct IoCounters {
        read_ops: u64,
        write_ops: u64,
        other_ops: u64,
        read_bytes: u64,
        write_bytes: u64,
        other_bytes: u64,
    }
    #[repr(C)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory: usize,
        peak_job_memory: usize,
    }
    #[repr(C)]
    struct ThreadEntry {
        size: u32,
        usage: u32,
        thread_id: u32,
        owner_pid: u32,
        base_priority: i32,
        delta_priority: i32,
        flags: u32,
    }
    #[repr(C)]
    struct Accounting {
        total_user: i64,
        total_kernel: i64,
        period_user: i64,
        period_kernel: i64,
        page_faults: u32,
        total_processes: u32,
        active_processes: u32,
        terminated_processes: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, len: u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
        fn QueryInformationJobObject(
            job: Handle,
            class: i32,
            info: *mut c_void,
            len: u32,
            returned: *mut u32,
        ) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
        fn Thread32First(snapshot: Handle, entry: *mut ThreadEntry) -> i32;
        fn Thread32Next(snapshot: Handle, entry: *mut ThreadEntry) -> i32;
        fn OpenThread(access: u32, inherit: i32, id: u32) -> Handle;
        fn ResumeThread(thread: Handle) -> u32;
    }
    struct Owned(isize);
    impl Owned {
        fn handle(&self) -> Handle {
            self.0 as Handle
        }
    }
    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.handle());
            }
        }
    }
    fn last(operation: &str) -> HhError {
        io_error(operation, std::io::Error::last_os_error())
    }
    pub struct Tree {
        job: Owned,
        attached: bool,
        terminated: bool,
    }
    impl Tree {
        pub fn prepare(command: &mut Command) -> HostResult<Self> {
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return Err(last("direct_process_create_job"));
            }
            let job = Owned(job as isize);
            // All fields are integer/POD; zero initialization is valid.
            let mut limits: ExtendedLimits = unsafe { std::mem::zeroed() };
            limits.basic.flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if unsafe {
                SetInformationJobObject(
                    job.handle(),
                    9,
                    (&limits as *const ExtendedLimits).cast(),
                    std::mem::size_of::<ExtendedLimits>() as u32,
                )
            } == 0
            {
                return Err(last("direct_process_configure_job"));
            }
            command.creation_flags(0x00000004 | 0x08000000); // CREATE_SUSPENDED | CREATE_NO_WINDOW
            Ok(Self {
                job,
                attached: false,
                terminated: false,
            })
        }
        pub fn attach(&mut self, child: &Child) -> HostResult<()> {
            let handle = child
                .raw_handle()
                .ok_or_else(|| process_error("Suspended child process handle missing"))?;
            if unsafe { AssignProcessToJobObject(self.job.handle(), handle) } == 0 {
                return Err(last("direct_process_assign_job"));
            }
            self.attached = true;
            let pid = child
                .id()
                .ok_or_else(|| process_error("Suspended child PID missing"))?;
            let snapshot = unsafe { CreateToolhelp32Snapshot(0x00000004, 0) }; // TH32CS_SNAPTHREAD
            if snapshot as isize == -1 {
                return Err(last("direct_process_thread_snapshot"));
            }
            let snapshot = Owned(snapshot as isize);
            let mut entry: ThreadEntry = unsafe { std::mem::zeroed() };
            entry.size = std::mem::size_of::<ThreadEntry>() as u32;
            if unsafe { Thread32First(snapshot.handle(), &mut entry) } == 0 {
                return Err(last("direct_process_thread_first"));
            }
            let mut id = None;
            loop {
                if entry.owner_pid == pid {
                    if id.replace(entry.thread_id).is_some() {
                        return Err(process_error("Suspended process has more than one thread"));
                    }
                }
                entry.size = std::mem::size_of::<ThreadEntry>() as u32;
                if unsafe { Thread32Next(snapshot.handle(), &mut entry) } == 0 {
                    let err = std::io::Error::last_os_error();
                    if err.raw_os_error() != Some(18) {
                        return Err(io_error("direct_process_thread_next", err));
                    }
                    break;
                }
            }
            let id = id.ok_or_else(|| process_error("Suspended initial thread missing"))?;
            let thread = unsafe { OpenThread(0x0002, 0, id) }; // THREAD_SUSPEND_RESUME
            if thread.is_null() {
                return Err(last("direct_process_open_thread"));
            }
            let thread = Owned(thread as isize);
            let count = unsafe { ResumeThread(thread.handle()) };
            if count == u32::MAX {
                return Err(last("direct_process_resume_thread"));
            }
            if count != 1 {
                return Err(process_error("Unexpected initial thread suspension count"));
            }
            Ok(())
        }
        pub fn terminate(&mut self) -> HostResult<()> {
            if self.attached && !self.terminated {
                if unsafe { TerminateJobObject(self.job.handle(), 1) } == 0 {
                    return Err(last("direct_process_terminate_job"));
                }
                self.terminated = true;
            }
            Ok(())
        }
        pub fn confirm_empty(&self) -> HostResult<()> {
            if !self.attached {
                return Ok(());
            } // never resumed if assignment failed
            let mut accounting: Accounting = unsafe { std::mem::zeroed() };
            if unsafe {
                QueryInformationJobObject(
                    self.job.handle(),
                    1,
                    (&mut accounting as *mut Accounting).cast(),
                    std::mem::size_of::<Accounting>() as u32,
                    std::ptr::null_mut(),
                )
            } == 0
            {
                return Err(last("direct_process_query_job"));
            }
            if accounting.active_processes != 0 {
                return Err(process_error(
                    "Job still has active processes; physical reap unconfirmed",
                ));
            }
            Ok(())
        }
    }
}

#[cfg(unix)]
mod process_tree {
    use super::*;
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    pub struct Tree {
        pgid: Option<i32>,
        terminated: bool,
    }
    impl Tree {
        pub fn prepare(command: &mut Command) -> HostResult<Self> {
            command.process_group(0);
            Ok(Self {
                pgid: None,
                terminated: false,
            })
        }
        pub fn attach(&mut self, child: &Child) -> HostResult<()> {
            self.pgid = Some(
                i32::try_from(
                    child
                        .id()
                        .ok_or_else(|| process_error("Child PID missing"))?,
                )
                .map_err(|_| process_error("Child PID out of range"))?,
            );
            Ok(())
        }
        pub fn terminate(&mut self) -> HostResult<()> {
            if let Some(pgid) = self.pgid.filter(|_| !self.terminated) {
                if unsafe { kill(-pgid, 9) } != 0 {
                    let err = std::io::Error::last_os_error();
                    if err.raw_os_error() != Some(3) {
                        return Err(io_error("direct_process_kill_group", err));
                    }
                }
                self.terminated = true;
            }
            Ok(())
        }
        pub fn confirm_empty(&self) -> HostResult<()> {
            if let Some(pgid) = self.pgid {
                if unsafe { kill(-pgid, 0) } == 0
                    || std::io::Error::last_os_error().raw_os_error() != Some(3)
                {
                    return Err(process_error(
                        "Process group still exists; physical reap unconfirmed",
                    ));
                }
            }
            Ok(())
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = self.terminate();
        }
    }
}
