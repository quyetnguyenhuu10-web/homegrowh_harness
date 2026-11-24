//! Chat-owned per-Send native executor. Root is an external peer; local
//! policy authority and process lifetime are not inferred from HTTP receipts.
use super::{
    presentation::SendIdentity,
    send_coordinator::SendExecutor,
    tool_dispatch_policy::{ResolvedToolPolicy, ToolDispatchPolicyOwner},
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireValue as W,
    native_session_tool_executor::NativeExecutorProcess,
};
use futures_util::future::BoxFuture;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as SyncMutex},
    time::Duration,
};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
type R<T> = Result<T, WireHhError>;
fn fault(op: &str, kind: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, kind, msg).into()
}
fn protocol(msg: &str) -> WireHhError {
    fault("tool_executor", "protocol_error", msg)
}
fn state(msg: &str) -> WireHhError {
    fault("tool_executor", "state_error", msg)
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn obj<const N: usize>(a: [(&str, W); N]) -> W {
    W::Object(a.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn put(v: &mut W, k: &str, x: W) {
    if let W::Object(o) = v {
        o.insert(k.into(), x);
    }
}
fn field<'a>(v: &'a W, k: &str) -> Option<&'a str> {
    v.get(k)?.as_str()
}
fn id(s: &str) -> bool {
    !s.is_empty() && !s.contains('\0')
}
fn dec(s: &str) -> bool {
    !s.is_empty() && (s == "0" || !s.starts_with('0')) && s.bytes().all(|b| b.is_ascii_digit())
}
fn packet_id(s: &str) -> bool {
    let mut p = s.split('.');
    p.next() == Some("tool")
        && p.next() == Some("reply")
        && p.next()
            .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        && p.next()
            .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        && p.next().is_none()
}
fn version(v: &W) -> bool {
    v.get("version")
        .and_then(W::as_number)
        .and_then(|n| n.safe_u64())
        == Some(1)
}
fn keys(v: &W, allowed: &[&str]) -> bool {
    v.as_object().is_some_and(|o| {
        o.keys()
            .all(|k| k.as_str().is_some_and(|k| allowed.contains(&k)))
    })
}
fn error_value(e: &WireHhError) -> W {
    obj([
        ("source", W::String(e.source.clone())),
        ("operation", W::String(e.operation.clone())),
        ("type", W::String(e.kind.clone())),
        ("message", W::String(e.message.clone())),
        ("data", W::Array(e.data.clone())),
        (
            "causes",
            W::Array(e.causes.iter().map(error_value).collect()),
        ),
    ])
}
fn native_error(v: &W) -> R<Option<WireHhError>> {
    match v.get("error") {
        Some(W::Null) => Ok(None),
        Some(e) => WireHhError::from_http_json(e.clone())
            .map(Some)
            .map_err(|_| protocol("Invalid Native error envelope")),
        None => Err(protocol("Missing Native error envelope")),
    }
}
#[derive(Clone, Debug)]
pub struct ToolRoute {
    pub request_id: String,
    pub turn_id: String,
    pub tool_index: String,
    pub tool_call_id: String,
}
fn validate_execute(route: &ToolRoute, packet: &W) -> R<()> {
    if field(packet, "id") != Some(route.request_id.as_str())
        || !dec(&route.turn_id)
        || route.turn_id == "0"
        || !dec(&route.tool_index)
        || !id(&route.tool_call_id)
        || !version(packet)
        || !field(packet, "id").is_some_and(packet_id)
        || field(packet, "operation") != Some("execute")
        || !matches!(
            field(packet, "lane"),
            Some("ordinary" | "batch" | "isolated")
        )
        || field(packet, "turn_id") != Some(&route.turn_id)
        || field(packet, "tool_index") != Some(&route.tool_index)
        || !matches!(
            packet.get("trusted_unsandboxed"),
            None | Some(W::Bool(false))
        )
        || !keys(
            packet,
            &[
                "version",
                "id",
                "operation",
                "lane",
                "call",
                "turn_id",
                "tool_index",
                "trusted_unsandboxed",
            ],
        )
    {
        return Err(fault(
            "tool_dispatch",
            "protocol_error",
            "Native packet does not match its exact Root routing identity",
        ));
    }
    let call = packet.get("call").ok_or_else(|| {
        fault(
            "tool_dispatch",
            "protocol_error",
            "Native packet does not match its exact Root routing identity",
        )
    })?;
    let f = call.get("function").ok_or_else(|| {
        fault(
            "tool_dispatch",
            "protocol_error",
            "Native packet does not match its exact Root routing identity",
        )
    })?;
    if field(call, "id") != Some(&route.tool_call_id)
        || !field(f, "name").is_some_and(id)
        || !matches!(f.get("arguments"), Some(W::String(_)))
    {
        return Err(fault(
            "tool_dispatch",
            "protocol_error",
            "Native packet does not match its exact Root routing identity",
        ));
    }
    Ok(())
}
fn validate_finish(packet: &W) -> R<()> {
    if !version(packet)
        || !field(packet, "id").is_some_and(packet_id)
        || field(packet, "operation") != Some("finish")
        || !keys(packet, &["version", "id", "operation"])
    {
        return Err(fault(
            "tool_finish",
            "protocol_error",
            "Invalid original native finish packet",
        ));
    }
    Ok(())
}
pub trait ExecutorHooks: Send + Sync + 'static {
    fn report(&self, error: WireHhError);
    fn report_progress(
        &self,
        identity: SendIdentity,
        route: ToolRoute,
        offset: usize,
        events: Vec<W>,
    ) -> BoxFuture<'_, R<()>>;
    fn approve_workspace(
        &self,
        identity: SendIdentity,
        route: ToolRoute,
        path: String,
        reason: Option<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<Option<String>>>;
    fn approve_terminal(
        &self,
        identity: SendIdentity,
        route: ToolRoute,
        commands: Vec<W>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<bool>>;
    /// Conversation tools run through the actual Chat admission owner, never
    /// through Native's local tool implementation or a Root staging shortcut.
    fn conversation_tool(
        &self,
        _identity: SendIdentity,
        _route: ToolRoute,
        request: super::conversation_agent::AgentRequest,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, R<W>> {
        Box::pin(async move { Err(request.unavailable()) })
    }
}
#[derive(Clone, Debug)]
pub struct TerminalGrant {
    pub turn_id: String,
    pub tool_index: String,
    pub tool_call_id: String,
    pub child_index: Option<u8>,
    pub commands: Vec<W>,
}
fn valid_commands(commands: &[W]) -> bool {
    (1..=32).contains(&commands.len()) && commands.iter().all(|v| v.as_str().is_some_and(id))
}
struct Approval {
    turn: String,
    index: String,
    commands: Vec<W>,
}
struct Running {
    lease: ResolvedToolPolicy,
    process: NativeExecutorProcess,
    receipts: HashMap<String, (String, R<W>)>,
    executed: HashSet<String>,
    approvals: HashMap<String, Approval>,
    failure: Option<WireHhError>,
}
struct Resident {
    stop: CancellationToken,
    state: Arc<Mutex<Option<Running>>>,
    cleanup: Mutex<Option<R<()>>>,
}
struct OwnerState {
    closed: bool,
    residents: HashMap<SendIdentity, Arc<Resident>>,
}
struct Inner {
    policy: Arc<ToolDispatchPolicyOwner>,
    executable: PathBuf,
    standalone: bool,
    hooks: Arc<dyn ExecutorHooks>,
    state: SyncMutex<OwnerState>,
}
#[derive(Clone)]
pub struct SessionToolExecutorOwner(Arc<Inner>);
fn combine(a: R<()>, b: R<()>) -> R<()> {
    match (a, b) {
        (Ok(()), r) | (r, Ok(())) => r,
        (Err(mut a), Err(b)) => {
            a.causes.push(b);
            Err(a)
        }
    }
}
fn exit_result(receipt: crate::dependencies::native_session_tool_executor::ExitReceipt) -> R<()> {
    if receipt.success {
        return Ok(());
    }
    let mut e = fault(
        "tool_executor_close",
        "dependency_error",
        "Native executor exited unsuccessfully",
    );
    e.data
        .push(serde_json::json!({"code":receipt.code,"stderr":receipt.stderr}).into());
    Err(e)
}
impl SessionToolExecutorOwner {
    pub fn new(
        policy: Arc<ToolDispatchPolicyOwner>,
        executable: PathBuf,
        standalone: bool,
        hooks: Arc<dyn ExecutorHooks>,
    ) -> R<Self> {
        if !executable.is_absolute() {
            return Err(fault(
                "tool_executor_start",
                "configuration_error",
                "Native executor path must be absolute",
            ));
        }
        Ok(Self(Arc::new(Inner {
            policy,
            executable,
            standalone,
            hooks,
            state: SyncMutex::new(OwnerState {
                closed: false,
                residents: HashMap::new(),
            }),
        })))
    }
    fn get(&self, id: &SendIdentity) -> R<Arc<Resident>> {
        self.0
            .state
            .lock()
            .expect("executor owner")
            .residents
            .get(id)
            .cloned()
            .ok_or_else(|| state("Send has no active native executor"))
    }
    fn remove(&self, id: &SendIdentity, r: &Arc<Resident>) {
        let mut s = self.0.state.lock().expect("executor owner");
        if s.residents.get(id).is_some_and(|v| Arc::ptr_eq(v, r)) {
            s.residents.remove(id);
        }
    }
    pub async fn prepare_send(&self, identity: SendIdentity, db: PathBuf) -> R<W> {
        let conversation = identity
            .conversation_id
            .as_str()
            .ok_or_else(|| protocol("Invalid conversation identity"))?
            .to_owned();
        let send = identity
            .send_id
            .as_str()
            .ok_or_else(|| protocol("Invalid Send identity"))?
            .to_owned();
        if !db.is_absolute() {
            return Err(protocol(
                "Native conversation database directory must be absolute",
            ));
        }
        let db = db
            .to_str()
            .ok_or_else(|| protocol("Native database directory is not Unicode"))?
            .to_owned();
        let r = Arc::new(Resident {
            stop: CancellationToken::new(),
            state: Arc::new(Mutex::new(None)),
            cleanup: Mutex::new(None),
        });
        // Reserve and take the opening lock before publication; release cannot
        // overtake the initial policy/process acquisition.
        let opening = r.state.clone().try_lock_owned().expect("new resident");
        {
            let mut s = self.0.state.lock().expect("executor owner");
            if s.closed || s.residents.contains_key(&identity) {
                return Err(state("Executor owner closed or Send already prepared"));
            }
            s.residents.insert(identity.clone(), r.clone());
        }
        let owner = self.clone();
        let task_r = r.clone();
        tokio::spawn(async move {
            let mut slot = opening;
            if task_r.stop.is_cancelled() {
                return Err(state("Send closed during opening"));
            }
            let lease = match owner.0.policy.resolve_policy(&conversation, &send).await {
                Ok(p) => p,
                Err(e) => {
                    owner.remove(&identity, &task_r);
                    return Err(e);
                }
            };
            let result = async {
                if task_r.stop.is_cancelled() {
                    return Err(state("Send closed during opening"));
                }
                let mut process =
                    NativeExecutorProcess::launch(&owner.0.executable, owner.0.standalone)?;
                let mut policy = lease.policy.clone();
                put(&mut policy, "conversation_db_path", st(&db));
                let init = obj([
                    ("version", serde_json::json!(1).into()),
                    ("operation", st("init")),
                    ("policy", policy),
                ]);
                let startup = tokio::time::timeout(Duration::from_secs(30), async {
                    process.write(&init, &task_r.stop).await?;
                    let frame = process.read(&task_r.stop).await?;
                    if !version(&frame) || field(&frame, "operation") != Some("ready") {
                        return Err(protocol("Invalid Native ready packet"));
                    }
                    if let Some(e) = native_error(&frame)? {
                        return Err(e);
                    }
                    if task_r.stop.is_cancelled() {
                        return Err(state("Send closed during opening"));
                    }
                    Ok(())
                })
                .await
                .unwrap_or_else(|_| {
                    Err(fault(
                        "tool_executor_start",
                        "timeout",
                        "Native executor did not become ready",
                    ))
                });
                // Keep the process and lease until a real exit receipt exists,
                // even when the ready handshake failed.
                Ok::<_, WireHhError>((process, startup))
            }
            .await;
            match result {
                Ok((mut process, startup)) => {
                    if let Err(mut e) = startup {
                        match process.shutdown().await {
                            Ok(receipt) => {
                                if let Err(c) = exit_result(receipt) {
                                    e.causes.push(c);
                                }
                                let cleanup = lease.release().await;
                                if let Err(c) = &cleanup {
                                    e.causes.push(c.clone());
                                }
                                *task_r.cleanup.lock().await = Some(cleanup.clone());
                                if cleanup.is_ok() {
                                    owner.remove(&identity, &task_r);
                                }
                            }
                            Err(c) => {
                                e.causes.push(c);
                                *slot = Some(Running {
                                    lease,
                                    process,
                                    receipts: HashMap::new(),
                                    executed: HashSet::new(),
                                    approvals: HashMap::new(),
                                    failure: Some(e.clone()),
                                });
                            }
                        }
                        return Err(e);
                    }
                    let policy = lease.policy.clone();
                    *slot = Some(Running {
                        lease,
                        process,
                        receipts: HashMap::new(),
                        executed: HashSet::new(),
                        approvals: HashMap::new(),
                        failure: None,
                    });
                    Ok(policy)
                }
                Err(mut e) => {
                    let cleanup = lease.release().await;
                    if let Err(c) = &cleanup {
                        e.causes.push(c.clone());
                    }
                    *task_r.cleanup.lock().await = Some(cleanup.clone());
                    if cleanup.is_ok() {
                        owner.remove(&identity, &task_r);
                    }
                    Err(e)
                }
            }
        })
        .await
        .map_err(|e| {
            WireHhError::from(HhError::from_std_error(
                "chat_workspace",
                "tool_executor_start",
                &e,
            ))
        })?
    }
    pub async fn release_send(&self, identity: SendIdentity) -> R<()> {
        let r = match self.get(&identity) {
            Ok(v) => v,
            Err(_) => return Ok(()),
        };
        r.stop.cancel();
        let owner = self.clone();
        tokio::spawn(async move {
            let mut slot = r.state.lock().await;
            let mut receipt = r.cleanup.lock().await;
            if let Some(result) = receipt.as_ref() {
                return result.clone();
            }
            let result = if let Some(mut running) = slot.take() {
                let child = match running.process.shutdown().await {
                    Ok(receipt) => exit_result(receipt),
                    Err(e) => {
                        *slot = Some(running);
                        return Err(e);
                    }
                };
                let policy = running.lease.release().await;
                combine(child, policy)
            } else {
                Ok(())
            };
            *receipt = Some(result.clone());
            if result.is_ok() {
                owner.remove(&identity, &r);
            }
            result
        })
        .await
        .map_err(|e| {
            WireHhError::from(HhError::from_std_error(
                "chat_workspace",
                "tool_executor_close",
                &e,
            ))
        })?
    }
    pub async fn close(&self) -> R<()> {
        let ids = {
            let mut s = self.0.state.lock().expect("executor owner");
            s.closed = true;
            s.residents.keys().cloned().collect::<Vec<_>>()
        };
        let mut result = Ok(());
        for id in ids {
            result = combine(result, self.release_send(id).await);
        }
        result
    }
    pub async fn grant_terminal(&self, identity: &SendIdentity, g: TerminalGrant) -> R<()> {
        if !dec(&g.turn_id)
            || g.turn_id == "0"
            || !dec(&g.tool_index)
            || !id(&g.tool_call_id)
            || !valid_commands(&g.commands)
            || g.child_index.is_some_and(|i| i >= 64)
        {
            return Err(fault(
                "grant_terminal",
                "validation_error",
                "Invalid exact terminal approval",
            ));
        }
        let resident = self.get(identity)?;
        let mut slot = resident.state.lock().await;
        let running = active(&mut slot, &resident.stop)?;
        let key = g.child_index.map_or(g.tool_call_id.clone(), |i| {
            format!("{}/child/{i}", g.tool_call_id)
        });
        if running.executed.contains(&key) || running.approvals.contains_key(&key) {
            let mut e = fault(
                "grant_terminal",
                "state_error",
                if running.executed.contains(&key) {
                    "Approval arrived after this tool call was executed"
                } else {
                    "Terminal call was already approved"
                },
            );
            e.data.push(serde_json::json!({"id":key}).into());
            return Err(e);
        }
        running.approvals.insert(
            key,
            Approval {
                turn: g.turn_id,
                index: g.tool_index,
                commands: g.commands,
            },
        );
        Ok(())
    }
    pub async fn grant_workspace(&self, identity: &SendIdentity, path: String) -> R<()> {
        let resident = self.get(identity)?;
        tokio::spawn(async move {
            let mut slot = resident.state.lock().await;
            let running = active(&mut slot, &resident.stop)?;
            grant(running, &resident.stop, &path).await
        })
        .await
        .map_err(|e| {
            WireHhError::from(HhError::from_std_error(
                "chat_workspace",
                "grant_workspace",
                &e,
            ))
        })?
    }
    pub async fn dispatch(&self, identity: SendIdentity, route: ToolRoute, packet: W) -> R<W> {
        validate_execute(&route, &packet)?;
        self.run_packet(identity, Some(route), packet).await
    }
    pub async fn finish(&self, identity: SendIdentity, packet: W) -> R<W> {
        validate_finish(&packet)?;
        self.run_packet(identity, None, packet).await
    }
    async fn run_packet(
        &self,
        identity: SendIdentity,
        route: Option<ToolRoute>,
        packet: W,
    ) -> R<W> {
        let resident = self.get(&identity)?;
        let hooks = self.0.hooks.clone();
        // Once admitted, the packet has an owned task. Dropping a HTTP/SSE
        // waiter does not allow a duplicate native execute.
        tokio::spawn(async move {
            let mut slot = resident.state.lock().await;
            if resident.stop.is_cancelled() {
                return Err(state("Send is closing"));
            }
            let running = slot
                .as_mut()
                .ok_or_else(|| state("Native executor is not ready"))?;
            let request = field(&packet, "id").expect("validated packet").to_owned();
            let fingerprint = packet.to_json();
            if let Some((prior, result)) = running.receipts.get(&request) {
                return if *prior == fingerprint {
                    result.clone()
                } else {
                    Err(protocol("Native request ID reused with different packet"))
                };
            }
            if let Some(e) = &running.failure {
                return Err(e.clone());
            }
            if let Some(route) = &route {
                if !running.executed.insert(route.tool_call_id.clone()) {
                    return Err(protocol(
                        "Tool call already executed with a different request ID",
                    ));
                }
            }
            let result = execute(running, &resident.stop, hooks, identity, route, packet).await;
            running
                .receipts
                .insert(request, (fingerprint, result.clone()));
            result
        })
        .await
        .map_err(|e| {
            WireHhError::from(HhError::from_std_error(
                "chat_workspace",
                "tool_executor",
                &e,
            ))
        })?
    }
}
impl SendExecutor for SessionToolExecutorOwner {
    fn prepare(&self, id: SendIdentity, directory: PathBuf) -> BoxFuture<'_, R<()>> {
        Box::pin(async move { self.prepare_send(id, directory).await.map(|_| ()) })
    }
    fn release(&self, id: SendIdentity) -> BoxFuture<'_, R<()>> {
        Box::pin(self.release_send(id))
    }
}
fn active<'a>(slot: &'a mut Option<Running>, stop: &CancellationToken) -> R<&'a mut Running> {
    if stop.is_cancelled() {
        return Err(state("Send is closing"));
    }
    let r = slot
        .as_mut()
        .ok_or_else(|| state("Native executor is not ready"))?;
    if let Some(e) = &r.failure {
        return Err(e.clone());
    }
    Ok(r)
}
fn normalized_path(s: &str) -> String {
    #[cfg(windows)]
    {
        let s = s
            .strip_prefix(r"\\?\UNC\")
            .map(|p| format!(r"\\{p}"))
            .unwrap_or_else(|| s.strip_prefix(r"\\?\").unwrap_or(s).to_owned());
        s.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        s.to_owned()
    }
}
fn same_path(a: &str, b: &str) -> bool {
    normalized_path(a) == normalized_path(b)
}
fn canonical_directory(path: &str) -> R<String> {
    if !id(path) || path.trim() != path || !Path::new(path).is_absolute() {
        return Err(fault(
            "grant_workspace",
            "validation_error",
            "Workspace grant requires an absolute directory",
        ));
    }
    let p = std::fs::canonicalize(path).map_err(|e| {
        WireHhError::from(HhError::from_std_error(
            "chat_workspace",
            "grant_workspace",
            &e,
        ))
    })?;
    let text = p
        .to_str()
        .ok_or_else(|| protocol("Canonical directory is not Unicode"))?;
    if p.parent().is_none() || !p.is_dir() || !same_path(path, text) {
        return Err(fault(
            "grant_workspace",
            "validation_error",
            "Workspace grant requires a canonical non-root directory",
        ));
    }
    // Preserve Native-compatible spelling supplied by the approval authority.
    Ok(path.to_owned())
}
async fn grant(r: &mut Running, stop: &CancellationToken, path: &str) -> R<()> {
    let path = canonical_directory(path)?;
    let policy = &r.lease.policy;
    if !matches!(
        field(policy, "workspace_mode"),
        Some("workspace_rw_ask" | "workspace_rw_auto" | "workspace_ro_ask")
    ) {
        return Err(fault(
            "grant_workspace",
            "permission_denied",
            "Repository mode forbids workspace write grants",
        ));
    }
    let mut paths = policy
        .get("write_paths")
        .and_then(W::as_array)
        .ok_or_else(|| protocol("Malformed native policy write paths"))?
        .to_vec();
    let mut rules = policy
        .get("filesystem_permissions")
        .and_then(W::as_array)
        .ok_or_else(|| protocol("Malformed native policy filesystem rules"))?
        .to_vec();
    let workspace = field(policy, "workspace_path")
        .filter(|p| Path::new(p).is_absolute())
        .ok_or_else(|| protocol("Malformed native workspace path"))?;
    let old_ro = policy
        .get("workspace_read_only")
        .and_then(W::as_bool)
        .ok_or_else(|| protocol("Malformed native workspace mode"))?;
    if !paths.iter().all(|v| {
        v.as_str()
            .is_some_and(|p| id(p) && Path::new(p).is_absolute())
    }) || !rules.iter().all(|v| {
        field(v, "path").is_some_and(|p| id(p) && Path::new(p).is_absolute())
            && matches!(field(v, "access"), Some("read_only" | "read_write"))
    }) {
        return Err(protocol("Malformed native filesystem policy"));
    }
    let already = paths
        .iter()
        .any(|v| v.as_str().is_some_and(|p| same_path(p, &path)));
    if !already {
        paths.push(st(&path));
    }
    let len = rules.len();
    rules.retain(|v| {
        !(field(v, "access") == Some("read_only")
            && field(v, "path").is_some_and(|p| same_path(p, &path)))
    });
    let ro = old_ro && !same_path(workspace, &path);
    if already && len == rules.len() && ro == old_ro {
        return Ok(());
    }
    let request = format!("chat.grant.{}", uuid::Uuid::new_v4());
    let packet = obj([
        ("version", serde_json::json!(1).into()),
        ("operation", st("grant")),
        ("id", st(&request)),
        ("workspace_read_only", W::Bool(ro)),
        ("write_paths", W::Array(paths.clone())),
        ("filesystem_permissions", W::Array(rules.clone())),
    ]);
    let result = tokio::time::timeout(Duration::from_secs(30), async {
        r.process.write(&packet, stop).await?;
        let reply = r.process.read(stop).await?;
        if !version(&reply)
            || field(&reply, "id") != Some(&request)
            || field(&reply, "operation") != Some("granted")
        {
            return Err(protocol("Invalid Native grant acknowledgement"));
        }
        if let Some(e) = native_error(&reply)? {
            return Err(e);
        }
        if reply.get("value") != Some(&W::Bool(true)) {
            return Err(protocol(
                "Native grant acknowledgement did not confirm policy",
            ));
        }
        if stop.is_cancelled() {
            return Err(state("Send closed before grant completion"));
        }
        Ok(())
    })
    .await
    .unwrap_or_else(|_| {
        Err(fault(
            "grant_workspace",
            "timeout",
            "Native executor did not acknowledge the policy grant",
        ))
    });
    if let Err(e) = result {
        r.failure = Some(e.clone());
        return Err(e);
    }
    put(&mut r.lease.policy, "workspace_read_only", W::Bool(ro));
    put(&mut r.lease.policy, "write_paths", W::Array(paths));
    put(
        &mut r.lease.policy,
        "filesystem_permissions",
        W::Array(rules),
    );
    Ok(())
}
fn result_for(call: &W, value: W) -> W {
    obj([
        ("tool_call", call.clone()),
        (
            "result_message",
            obj([
                ("role", st("tool")),
                (
                    "tool_call_id",
                    call.get("id").expect("validated call").clone(),
                ),
                ("content", st(&value.to_json())),
            ]),
        ),
    ])
}
fn local_reply(packet: &W, value: W) -> W {
    obj([
        ("operation", st("executed")),
        (
            "value",
            result_for(packet.get("call").expect("execute"), value),
        ),
        ("error", W::Null),
        ("version", serde_json::json!(1).into()),
        ("id", packet.get("id").unwrap().clone()),
        ("events", W::Array(vec![])),
    ])
}
fn permissions(policy: &W, args: Option<&W>) -> W {
    if !args.and_then(W::as_object).is_some_and(|o| o.is_empty()) {
        return obj([
            ("status", st("error")),
            (
                "error",
                error_value(&fault(
                    "SessionPermissions",
                    "validation_error",
                    "SessionPermissions accepts an empty object only",
                )),
            ),
        ]);
    }
    let paths = policy
        .get("write_paths")
        .and_then(W::as_array)
        .unwrap_or(&[]);
    let rules = policy
        .get("filesystem_permissions")
        .and_then(W::as_array)
        .unwrap_or(&[]);
    let workspace = field(policy, "workspace_path").unwrap_or("");
    let network = field(policy, "network_access").unwrap_or("");
    let loopback = policy
        .get("host_loopback")
        .and_then(W::as_bool)
        .unwrap_or(false);
    let access = if policy.get("workspace_read_only").and_then(W::as_bool) == Some(true) {
        "read_only"
    } else {
        "read_write"
    };
    let list = |v: Vec<String>| {
        if v.is_empty() {
            " none".to_owned()
        } else {
            format!("\n{}", v.join("\n"))
        }
    };
    let text = format!(
        "active_repository: {workspace}\nnetwork_access: {network}\nhost_loopback: {loopback}\nfilesystem_access: {access}\nadditional_writable_directories:{}\nfilesystem_overrides:{}\n",
        list(
            paths
                .iter()
                .map(|p| format!("- {}", p.as_str().unwrap_or("")))
                .collect()
        ),
        list(
            rules
                .iter()
                .map(|r| format!(
                    "- {} | {}",
                    field(r, "path").unwrap_or(""),
                    field(r, "access").unwrap_or("")
                ))
                .collect()
        )
    );
    let value = obj([
        ("active_repository", st(workspace)),
        ("network_access", st(network)),
        ("host_loopback", W::Bool(loopback)),
        ("filesystem_access", st(access)),
        ("additional_writable_directories", W::Array(paths.to_vec())),
        ("filesystem_overrides", W::Array(rules.to_vec())),
        ("modelText", st(&text)),
    ]);
    obj([(
        "results",
        W::Array(vec![obj([
            ("ok", W::Bool(true)),
            ("error", W::Null),
            ("value", value),
        ])]),
    )])
}
async fn execute(
    r: &mut Running,
    stop: &CancellationToken,
    hooks: Arc<dyn ExecutorHooks>,
    identity: SendIdentity,
    route: Option<ToolRoute>,
    mut packet: W,
) -> R<W> {
    if let Some(route) = &route {
        let call = packet.get("call").unwrap();
        let f = call.get("function").unwrap();
        let name = field(f, "name").unwrap();
        let args = field(f, "arguments").and_then(|s| W::parse_js(s).ok());
        if matches!(name, "ListConversations" | "SendMessage") {
            let value = super::conversation_agent::execute(
                hooks.as_ref(),
                &identity,
                route,
                name,
                args.as_ref(),
                stop,
            )
            .await?;
            if stop.is_cancelled() {
                return Err(state("Send closed during conversation tool"));
            }
            return Ok(local_reply(&packet, value));
        }
        if name == "SessionPermissions" {
            return Ok(local_reply(
                &packet,
                permissions(&r.lease.policy, args.as_ref()),
            ));
        }
        if name == "RequestWorkspaceAccess" {
            let requested = args
                .as_ref()
                .and_then(|a| field(a, "path"))
                .unwrap_or("")
                .to_owned();
            if id(&requested) && Path::new(&requested).is_absolute() {
                let reason = args
                    .as_ref()
                    .and_then(|a| field(a, "reason"))
                    .map(str::to_owned);
                let approval = tokio::select! {biased;_=stop.cancelled()=>return Err(state("Send closed during approval")),v=hooks.approve_workspace(identity.clone(),route.clone(),requested.clone(),reason,stop.clone())=>v?};
                if let Some(path) = approval {
                    grant(r, stop, &path).await?;
                }
            }
            let approved = canonical_directory(&requested).ok().is_some_and(|p| {
                r.lease
                    .policy
                    .get("write_paths")
                    .and_then(W::as_array)
                    .is_some_and(|a| {
                        a.iter()
                            .any(|v| v.as_str().is_some_and(|v| same_path(v, &p)))
                    })
            });
            return Ok(local_reply(
                &packet,
                obj([
                    ("status", st(if approved { "approved" } else { "denied" })),
                    ("access", st(if approved { "read_write" } else { "none" })),
                    ("path", st(&requested)),
                    (
                        "applies_to",
                        st(if approved { "following_tools" } else { "none" }),
                    ),
                ]),
            ));
        }
        let mut permitted = false;
        if let Some(g) = r.approvals.remove(&route.tool_call_id) {
            if name != "TerminalRun"
                || g.turn != route.turn_id
                || g.index != route.tool_index
                || args.as_ref().and_then(|a| a.get("sandbox")) != Some(&W::Bool(false))
                || args
                    .as_ref()
                    .and_then(|a| a.get("commands"))
                    .and_then(W::as_array)
                    != Some(g.commands.as_slice())
            {
                let mut e = fault(
                    "grant_terminal",
                    "permission_denied",
                    "Approved terminal call identity or commands changed",
                );
                e.data
                    .push(serde_json::json!({"callId":route.tool_call_id}).into());
                return Ok(obj([
                    ("operation", st("failed")),
                    ("value", W::Null),
                    ("error", error_value(&e)),
                    ("version", serde_json::json!(1).into()),
                    ("id", packet.get("id").unwrap().clone()),
                    ("events", W::Array(vec![])),
                ]));
            }
            permitted = true;
        } else if name == "TerminalRun"
            && args.as_ref().and_then(|a| a.get("sandbox")) == Some(&W::Bool(false))
        {
            if let Some(commands) = args
                .as_ref()
                .and_then(|a| a.get("commands"))
                .and_then(W::as_array)
                .filter(|a| valid_commands(a))
            {
                permitted = tokio::select! {biased;_=stop.cancelled()=>return Err(state("Send closed during terminal approval")),v=hooks.approve_terminal(identity.clone(),route.clone(),commands.to_vec(),stop.clone())=>v?};
            }
        }
        if permitted && field(&packet, "lane") == Some("isolated") {
            return Err(fault(
                "tool_executor",
                "permission_denied",
                "Isolated lane cannot run unsandboxed",
            ));
        }
        put(&mut packet, "trusted_unsandboxed", W::Bool(permitted));
    }
    let expected = field(&packet, "id").unwrap().to_owned();
    let outcome=async{
        r.process.write(&packet,stop).await?;
        let mut events=Vec::new();
        let (progress_tx,mut progress_rx)=tokio::sync::mpsc::unbounded_channel::<(ToolRoute,usize,W)>();
        let progress_hooks=hooks.clone();
        let progress_id=identity.clone();
        let progress_stop=stop.clone();
        let progress_task=tokio::spawn(async move{
            while let Some((route,offset,event))=progress_rx.recv().await{
                let reported=tokio::select!{biased;_=progress_stop.cancelled()=>return Err(state("Send closed during native progress")),v=progress_hooks.report_progress(progress_id.clone(),route,offset,vec![event])=>v};
                if let Err(e)=reported{progress_hooks.report(e);}
            }
            Ok::<_,WireHhError>(())
        });
        let reply_result=async{
        loop{
            let mut reply=r.process.read(stop).await?;
            if !version(&reply){return Err(protocol("Invalid Native packet version"));}
            if field(&reply,"operation")==Some("event"){
                let event=reply.get("event").filter(|e|e.as_object().is_some()).ok_or_else(||protocol("Invalid Native event packet"))?.clone();
                let offset=events.len();events.push(event.clone());
                if let Some(route)=route.clone(){progress_tx.send((route,offset,event)).map_err(|_|state("Native progress worker stopped"))?;}
                // Progress is reported by a separate ordered task.
                // Preserve events even if Root progress acknowledgement fails.
                continue;
            }
            if field(&reply,"id")!=Some(&expected){return Err(protocol("Unexpected Native reply identity"));}
            let expected_op=if route.is_some(){"executed"}else{"finished"};
            if !matches!(field(&reply,"operation"),Some("failed"))&&field(&reply,"operation")!=Some(expected_op){return Err(protocol("Unexpected Native reply operation"));}
            native_error(&reply)?;
            put(&mut reply,"events",W::Array(events));return Ok(reply);
        }
        }.await;
        drop(progress_tx);
        let progress=progress_task.await.map_err(|e|WireHhError::from(HhError::from_std_error("chat_workspace","tool_progress",&e)))?;
        match (reply_result,progress){
            (Ok(reply),Ok(()))=>Ok(reply),
            (Err(e),Ok(()))|(Ok(_),Err(e))=>Err(e),
            (Err(mut e),Err(c))=>{e.causes.push(c);Err(e)}
        }
    }.await;
    if let Err(e) = &outcome {
        r.failure = Some(e.clone());
        if !stop.is_cancelled() {
            hooks.report(e.clone());
        }
    }
    outcome
}
#[cfg(test)]
mod tests {
    use super::*;
    fn execute_packet() -> W {
        W::parse_js(r#"{"version":1,"id":"tool.reply.1.2","operation":"execute","lane":"ordinary","call":{"id":"c","function":{"name":"TerminalRun","arguments":"{}"}},"turn_id":"1","tool_index":"2"}"#).unwrap()
    }
    fn route() -> ToolRoute {
        ToolRoute {
            request_id: "tool.reply.1.2".into(),
            turn_id: "1".into(),
            tool_index: "2".into(),
            tool_call_id: "c".into(),
        }
    }
    #[test]
    fn exact_wire_validation() {
        let p = execute_packet();
        assert!(validate_execute(&route(), &p).is_ok());
        let mut p = p;
        put(&mut p, "trusted_unsandboxed", W::Bool(true));
        assert!(validate_execute(&route(), &p).is_err());
        let mut r = route();
        r.turn_id = "01".into();
        assert!(validate_execute(&r, &execute_packet()).is_err());
        let mut r = route();
        r.request_id = "unrelated-root-envelope-id".into();
        let e = validate_execute(&r, &execute_packet()).unwrap_err();
        assert_eq!(e.operation.as_str(), Some("tool_dispatch"));
        assert_eq!(
            e.message.as_str(),
            Some("Native packet does not match its exact Root routing identity")
        );
    }
    #[test]
    fn finish_rejects_unknown_fields() {
        assert!(
            validate_finish(
                &W::parse_js(r#"{"version":1,"id":"tool.reply.1.2","operation":"finish"}"#)
                    .unwrap()
            )
            .is_ok()
        );
        assert!(
            validate_finish(
                &W::parse_js(
                    r#"{"version":1,"id":"tool.reply.1.2","operation":"finish","lane":"ordinary"}"#
                )
                .unwrap()
            )
            .is_err()
        );
    }
    #[test]
    fn exact_permission_text() {
        let p=W::parse_js(r#"{"workspace_path":"C:/repo","network_access":"none","host_loopback":false,"workspace_read_only":true,"write_paths":[],"filesystem_permissions":[]}"#).unwrap();
        let a = W::parse_js("{}").unwrap();
        let v = permissions(&p, Some(&a));
        assert!(v.to_json().contains("filesystem_overrides: none\\n"));
        assert!(v.to_json().contains("read_only"));
    }
    #[test]
    fn conversation_result_preserves_original_call_and_packet_ids() {
        let p = W::parse_js(r#"{"version":1,"id":"tool.reply.1.2","operation":"execute","lane":"batch","call":{"id":"batch-child","function":{"name":"SendMessage","arguments":"{}"}},"turn_id":"1","tool_index":"2"}"#).unwrap();
        let mut route = route();
        route.tool_call_id = "batch-child".into();
        validate_execute(&route, &p).unwrap();
        let content = obj([
            ("status", st("error")),
            ("value", W::Null),
            (
                "error",
                error_value(&fault("SendMessage", "validation_error", "invalid")),
            ),
        ]);
        let result = local_reply(&p, content.clone());
        assert_eq!(
            result.get("operation").and_then(W::as_str),
            Some("executed")
        );
        assert_eq!(result.get("id"), p.get("id"));
        assert_eq!(result.get("error"), Some(&W::Null));
        let value = result.get("value").unwrap();
        assert_eq!(value.get("tool_call"), p.get("call"));
        let message = value.get("result_message").unwrap();
        assert_eq!(message.get("role").and_then(W::as_str), Some("tool"));
        assert_eq!(
            message.get("tool_call_id").and_then(W::as_str),
            Some("batch-child")
        );
        assert_eq!(
            message.get("content").and_then(W::as_str),
            Some(content.to_json().as_str())
        );
    }
}
