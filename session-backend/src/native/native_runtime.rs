//! Root-owned Native Session V2 process and EventPort/CommandPort wire adapter.
//!
//! A successful open proves only an actual child emitted a valid protocol V5
//! ready EventPort frame with matching PID (when supplied). The Message Hub
//! receipt for send_command proves only transport acceptance. Neither is a
//! Native Session close, dispatcher flush ACK or a Send-finalization seal.

use std::collections::{HashSet, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::session_control::{Action, ControlLane, NativeControlHandle};
use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;

use crate::error::{HHError, JsonValue};
use crate::native_bridge::{HubDeliveryStatus, HubReceive, HubTransportLayout, NativeHubEndpoint};
use crate::native_cbor;
use crate::native_session::{
    parse_event, require_ready_handshake, NativeEvent, SessionCommand,
    NATIVE_SESSION_PROTOCOL_VERSION,
};

const READY_DEADLINE: Duration = Duration::from_secs(60);
const STDERR_TAIL: usize = 16 * 1024;

/// Result of an actual Native command_finished EventPort event. Message Hub's
/// send receipt is retained separately and never asserted as Native closure.
#[derive(Clone, Debug, PartialEq)]
pub struct NativeCommandResult {
    pub command_id: u64,
    pub state: String,
    pub result: Value,
    pub hub_message_id: String,
}

/// Each lease gets its own channel. The handle never owns the EventPort or
/// command counter. A successful receipt means submitted, NOT cancelled.
pub type NativeCancelHandle = NativeControlHandle;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResidentSessionState {
    Idle,
    Registered,
    Uncertain,
}
struct PendingCancel {
    id: u64,
    finished_event: bool,
    finished_command: bool,
}

/// Explicit process ownership and protocol-ready evidence. It is not a proof
/// of Native Session closure; the Root Send lifecycle owner must separately
/// establish an eligible terminal event, shutdown and dispatcher checkpoint.
pub struct NativeRuntime {
    hub: NativeHubEndpoint,
    process: OwnedProcess,
    ready: NativeEvent,
    child_pid: u32,
    executable: PathBuf,
    stderr: Arc<Mutex<Vec<u8>>>,
    stderr_reader: JoinHandle<()>,
    last_command_id: u64,
    unresolved_commands: HashSet<u64>,
    pending_events: VecDeque<NativeEvent>,
    session_state: ResidentSessionState,
    registration_rejected: bool,
    control: Option<ControlLane>,
    cancel: Option<PendingCancel>,
    cancel_attempt_id: Option<u64>,
    resident_binding: Option<(String, PathBuf)>,
}

// The process owner waits on the OS for its entire lifetime, including
// between commands. Dropping the sole kill sender also terminates this child.
// The cached result is a process observation, never Session close evidence.
struct OwnedProcess {
    exit: watch::Receiver<Option<Result<std::process::ExitStatus, HHError>>>,
    kill: Option<oneshot::Sender<()>>,
}
impl OwnedProcess {
    fn new(mut child: Child) -> Self {
        let (exit_tx, exit) = watch::channel(None);
        let (kill, kill_rx) = oneshot::channel();
        tokio::spawn(async move {
            let result = tokio::select! {
                result = child.wait() => result.map_err(|e| with_io("runtime_process", e)),
                _ = kill_rx => {
                    match child.start_kill() {
                        Ok(()) => child.wait().await.map_err(|e| with_io("runtime_process", e)),
                        Err(e) => Err(with_io("terminate_runtime", e)),
                    }
                }
            };
            exit_tx.send_replace(Some(result));
        });
        Self { exit, kill: Some(kill) }
    }
    fn observed(&self) -> Option<Result<std::process::ExitStatus, HHError>> {
        self.exit.borrow().clone()
    }
    async fn wait(&self) -> Result<std::process::ExitStatus, HHError> {
        Self::wait_receiver(self.exit.clone()).await
    }
    async fn wait_receiver(mut exit: watch::Receiver<Option<Result<std::process::ExitStatus, HHError>>>) -> Result<std::process::ExitStatus, HHError> {
        loop {
            if let Some(result) = exit.borrow_and_update().clone() { return result; }
            exit.changed().await.map_err(|_| fail("runtime_process", "system_error", "Native process owner ended without an exit observation"))?;
        }
    }
    fn terminate(&mut self) {
        if let Some(kill) = self.kill.take() { let _ = kill.send(()); }
    }
}

fn process_exited(pid: u32, status: std::process::ExitStatus) -> HHError {
    let mut error = fail("runtime_process", "process_error", "Native runtime process exited");
    error.data.push(JsonValue::Object(std::collections::BTreeMap::from([
        ("processId".into(), JsonValue::unsigned(u64::from(pid))),
        ("exitCode".into(), status.code().map_or(JsonValue::Null, |code| JsonValue::integer(i64::from(code)))),
        ("exitStatus".into(), JsonValue::String(status.to_string())),
    ])));
    error
}

impl NativeRuntime {
    /// Start a real source-built Session V2 child against a newly registered
    /// Root-owned EventPort. `arguments_before_pipe` is a trusted, preselected
    /// CLI prefix (multicall executable: ["--", "session_runtime_v2"]).
    pub async fn open(
        executable: &Path,
        layout: HubTransportLayout,
        arguments_before_pipe: &[OsString],
    ) -> Result<Self, HHError> {
        if !executable.is_absolute() || !executable.is_file() {
            return Err(fail(
                "open_runtime",
                "validation_error",
                "Native runtime executable must be an existing absolute file",
            ));
        }
        if arguments_before_pipe
            .iter()
            .any(|arg| arg.to_string_lossy().contains('\0'))
        {
            return Err(fail(
                "open_runtime",
                "validation_error",
                "Runtime argument contains NUL",
            ));
        }
        let hub = NativeHubEndpoint::open(executable, layout).await?;
        let mut command = Command::new(executable);
        command.args(arguments_before_pipe);
        command.arg(hub.endpoint());
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                hub.stop();
                return Err(with_io("open_runtime", error));
            }
        };
        let child_pid = child.id().ok_or_else(|| {
            fail(
                "open_runtime",
                "process_error",
                "Native runtime child has no PID",
            )
        })?;
        let stderr = Arc::new(Mutex::new(Vec::new()));
        let stderr_reader = if let Some(mut pipe) = child.stderr.take() {
            let target = Arc::clone(&stderr);
            tokio::spawn(async move {
                let mut buffer = [0u8; 4096];
                loop {
                    match pipe.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(size) => {
                            let mut tail = target
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            tail.extend_from_slice(&buffer[..size]);
                            if tail.len() > STDERR_TAIL {
                                let extra = tail.len() - STDERR_TAIL;
                                tail.drain(..extra);
                            }
                        }
                    }
                }
            })
        } else {
            tokio::spawn(async {})
        };

        let handshake = async {
            let cbor = hub.receive_application(READY_DEADLINE).await?;
            let raw = native_cbor::decode(&cbor)?;
            let parsed = parse_event(&raw)?;
            require_ready_handshake(&parsed)?;
            if let Some(process_id) = parsed.data.get("process_id") {
                let actual = process_id.as_u64().ok_or_else(|| {
                    fail(
                        "open_runtime",
                        "protocol_error",
                        "Native ready process_id is not a JS-safe integer",
                    )
                })?;
                if actual != u64::from(child_pid) {
                    return Err(fail(
                        "open_runtime",
                        "identity_error",
                        "Native ready PID differs from spawned child PID",
                    ));
                }
            }
            Ok::<NativeEvent, HHError>(parsed)
        };
        let mut process = OwnedProcess::new(child);
        let ready = tokio::select! {
            result = tokio::time::timeout(READY_DEADLINE + Duration::from_secs(3), handshake) => {
                match result {
                    Ok(Ok(event)) => event,
                    Ok(Err(error)) => {
                        hub.stop();
                        if let Some(Ok(status)) = process.observed() {
                            stderr_reader.abort();
                            let mut exit = process_exited(child_pid, status);
                            exit.causes.push(error);
                            return Err(exit);
                        }
                        process.terminate();
                        let _ = process.wait().await;
                        stderr_reader.abort();
                        return Err(error);
                    }
                    Err(_) => {
                        hub.stop();
                        process.terminate();
                        let _ = process.wait().await;
                        stderr_reader.abort();
                        return Err(fail("open_runtime", "timeout", "Native runtime ready handshake deadline exceeded"));
                    }
                }
            }
            exited = process.wait() => {
                hub.stop();
                stderr_reader.abort();
                return Err(match exited {
                    Ok(status) => process_exited(child_pid, status),
                    Err(e) => e,
                });
            }
        };
        Ok(Self {
            hub,
            process,
            ready,
            child_pid,
            executable: executable.to_path_buf(),
            stderr,
            stderr_reader,
            last_command_id: 0,
            unresolved_commands: HashSet::new(),
            pending_events: VecDeque::new(),
            session_state: ResidentSessionState::Idle,
            registration_rejected: false,
            control: None,
            cancel: None,
            cancel_attempt_id: None,
            resident_binding: None,
        })
    }

    pub fn ready_event(&self) -> &NativeEvent {
        &self.ready
    }
    pub fn child_pid(&self) -> u32 {
        self.child_pid
    }
    pub(crate) fn process_exit_notification(&self) -> impl std::future::Future<Output = Result<HHError, HHError>> + Send + 'static {
        let exit = self.process.exit.clone();
        let pid = self.child_pid;
        async move { OwnedProcess::wait_receiver(exit).await.map(|status| process_exited(pid, status)) }
    }
    pub fn executable(&self) -> &Path {
        &self.executable
    }
    pub(crate) fn new_control_lease(&mut self) -> NativeCancelHandle {
        let (lane, handle) = ControlLane::new();
        self.control = Some(lane);
        self.cancel = None;
        self.cancel_attempt_id = None;
        self.registration_rejected = false;
        handle
    }
    pub(crate) fn bind_resident(&mut self, owner: &crate::ConversationId, policy: &Path) {
        self.resident_binding = Some((owner.as_str().to_owned(), policy.to_owned()));
    }
    pub(crate) fn end_control_lease(&mut self) {
        self.control = None;
        self.cancel = None;
        self.cancel_attempt_id = None;
    }
    pub(crate) fn bind_cancel_intent(&mut self, flag: std::sync::Arc<std::sync::atomic::AtomicBool>) {
        if let Some(control) = self.control.as_mut() {
            control.bind_cancel_intent(flag);
        }
    }
    fn cancel_requested(&self) -> bool {
        self.control.as_ref().is_some_and(ControlLane::cancel_requested)
    }
    pub(crate) fn reusable(&mut self) -> Result<bool, HHError> {
        Ok(self.session_state == ResidentSessionState::Idle
            && self.unresolved_commands.is_empty()
            && self.pending_events.is_empty()
            && self.observed_process_exit()?.is_none())
    }
    pub fn cancellation_confirmed(&self) -> bool {
        self.cancel
            .as_ref()
            .is_some_and(|c| c.finished_event && c.finished_command)
            && self.session_state == ResidentSessionState::Idle
    }
    pub fn cancellation_pending(&self) -> bool {
        self.cancel.is_some()
    }
    pub(crate) fn cancel_command_id(&self) -> Option<u64> {
        self.cancel_attempt_id
    }
    pub(crate) fn last_dispatched_command_id(&self) -> u64 {
        self.last_command_id
    }
    pub(crate) fn registration_rejected(&self) -> bool {
        self.registration_rejected && self.session_state == ResidentSessionState::Idle
    }
    pub(crate) fn can_cancel(&self) -> bool {
        self.session_state == ResidentSessionState::Registered
    }
    pub fn pause_state(&self) -> crate::session_control::PauseState {
        self.control.as_ref().map_or(
            crate::session_control::PauseState::Running,
            ControlLane::pause_state,
        )
    }
    /// Pump controls BETWEEN completed transport receives. A second reader
    /// would race EventPort ownership, so even the immediate cancel command
    /// uses the sole monotonic command allocator.
    async fn service_cancel(&mut self, allow: bool) -> Result<(), HHError> {
        for _ in 0..8 {
            // The cancellation latch is independent of the bounded ordinary
            // queue and remains set even if the HTTP waiter disconnects.
            if allow && self.session_state == ResidentSessionState::Registered
                && self.cancel.is_none() && self.cancel_requested()
            {
                let id = self.next_command_id()?;
                let command = self.control.as_mut().unwrap().prepare(id, &Action::Cancel)?;
                self.cancel_attempt_id = Some(id);
                let submitted = self.send_command(&command).await.map(|_| id);
                if let Some(control) = &self.control {
                    control.acknowledge_cancel(id, submitted.clone());
                }
                submitted?;
                self.cancel = Some(PendingCancel { id, finished_event: false, finished_command: false });
            }
            let Some(request) = self.control.as_mut().and_then(|c| c.rx.try_recv().ok()) else {
                break;
            };
            if let Some(cancel) = &self.cancel {
                let result = if matches!(request.action, Action::Cancel) {
                    Ok(crate::native_session::json_uint64(cancel.id))
                } else {
                    Err(fail(
                        "session_control",
                        "cancelled",
                        "Native cancellation submitted",
                    ))
                };
                let _ = request.reply.send(result);
                continue;
            }
            if self.cancel_requested() {
                let _ = request.reply.send(Err(fail("session_control", "cancelled", "Native cancellation requested")));
                continue;
            }
            if !allow || self.session_state != ResidentSessionState::Registered {
                let _ = request.reply.send(Err(fail(
                    "session_control",
                    "state_error",
                    "Native Session is not accepting cancellation",
                )));
                continue;
            }
            let id = self.next_command_id()?;
            let command = match self.control.as_mut().unwrap().prepare(id, &request.action) {
                Ok(c) => c,
                Err(e) => {
                    let _ = request.reply.send(Err(e));
                    continue;
                }
            };
            match self.send_command(&command).await {
                Ok(_) => {
                    if matches!(request.action, Action::Cancel) {
                        self.cancel_attempt_id = Some(id);
                        self.cancel = Some(PendingCancel {
                            id,
                            finished_event: false,
                            finished_command: false,
                        });
                        let _ = request
                            .reply
                            .send(Ok(crate::native_session::json_uint64(id)));
                    } else {
                        self.control.as_mut().unwrap().pending(id, request);
                    }
                }
                Err(e) => {
                    let _ = request.reply.send(Err(e.clone()));
                    return Err(e);
                }
            }
        }
        Ok(())
    }
    fn observe_cancel(&mut self, event: &NativeEvent) -> Result<(), HHError> {
        if let Some(control) = self.control.as_mut() {
            control.observe(event)?;
        }
        let Some(c) = self.cancel.as_mut() else {
            return Ok(());
        };
        if event.source == "sessions_v2"
            && crate::native_session::uint64_value(&event.data["command_id"]) == Some(c.id)
        {
            if event.event_type == "cancel_finished" {
                c.finished_event = true;
            }
            // Preserve the original Native HHError on command_failed. A
            // cancel_failed event is not a positive closure receipt.
            if event.event_type == "cancel_failed" {
                c.finished_event = false;
            }
        }
        if event.command_id == Some(c.id) {
            if event.kind == "command_failed" {
                return Err(event.error.clone().unwrap_or_else(|| {
                    fail(
                        "cancel_session",
                        "protocol_error",
                        "Missing cancellation error",
                    )
                }));
            }
            if event.kind == "command_finished" {
                if event.state.as_deref() != Some("closed")
                    || event
                        .result
                        .as_ref()
                        .is_none_or(|r| r["cancel_requested"] != true)
                    || !c.finished_event
                {
                    return Err(fail(
                        "cancel_session",
                        "protocol_error",
                        "Native cancellation closure is unconfirmed",
                    ));
                }
                c.finished_command = true;
                self.session_state = ResidentSessionState::Idle;
            }
        }
        Ok(())
    }
    /// Next ID for the sole mutable command owner; never reset on Session close.
    pub fn next_command_id(&self) -> Result<u64, HHError> {
        self.last_command_id.checked_add(1).ok_or_else(|| {
            HHError::root(
                "native_command",
                "state_error",
                "Native command ID space exhausted",
            )
        })
    }

    pub fn protocol_version(&self) -> u64 {
        NATIVE_SESSION_PROTOCOL_VERSION
    }

    /// Send a validated Session command via CBOR. The returned ID acknowledges
    /// Message Hub transport routing, not the Native command's completion.
    pub async fn send_command(&mut self, command: &SessionCommand) -> Result<String, HHError> {
        self.ensure_running()?;
        if let (Some((owner, policy)), SessionCommand::RegisterSession { config, .. }) =
            (&self.resident_binding, command)
        {
            if config["conversation"]["terminal_owner_id"].as_str() != Some(owner)
                || config["conversation"]["conversation_id"].as_str() != Some(owner)
                || config["runtime"]["runtime_path"]
                    .as_str()
                    .is_none_or(|p| Path::new(p) != policy)
            {
                return Err(fail(
                    "register_session",
                    "permission_denied",
                    "Registration owner or runtime policy does not match resident lease",
                ));
            }
        }
        if command.command_id() <= self.last_command_id {
            return Err(fail(
                "send_command",
                "state_error",
                "Native Session command_id must increase monotonically",
            ));
        }
        if self.unresolved_commands.len() >= 128 && !matches!(command, SessionCommand::CancelSession { .. }) {
            return Err(fail(
                "send_command",
                "capacity",
                "Too many unresolved Native commands",
            ));
        }
        let wire = Value::Array(command.to_wire_value()?);
        let bytes = native_cbor::encode(&wire)?;
        if !matches!(command, SessionCommand::CancelSession { .. }) && self.cancel_requested() {
            if matches!(command, SessionCommand::RegisterSession { .. }) && self.session_state == ResidentSessionState::Idle {
                self.registration_rejected = true;
            }
            return Err(fail("send_command", "cancelled", "Native cancellation requested before command dispatch"));
        }
        // Burn this identity before any possibly ambiguous I/O failure. Retry
        // must never adopt the same command_id with a different command.
        if matches!(
            command,
            SessionCommand::RegisterSession { .. }
                | SessionCommand::CloseSession { .. }
                | SessionCommand::CancelSession { .. }
        ) {
            self.session_state = ResidentSessionState::Uncertain;
        }
        self.last_command_id = command.command_id();
        self.unresolved_commands.insert(command.command_id());
        // Do not cancel an in-flight Hub request on process exit. The
        // independent OS observer publishes immediately; cancelling here
        // would invalidate Hub request correlation and queued EventPort data.
        let result = self.hub.send_cbor(&bytes).await;
        match (result, self.process.observed()) {
            (Err(cause), Some(Ok(status))) => {
                let mut error = process_exited(self.child_pid, status);
                error.causes.push(cause);
                Err(error)
            }
            (result, _) => result,
        }
    }

    /// Receive the next actual EventPort wire event and validate its schema.
    /// Receipt-only transport frames are not published as application events.
    /// An EventPort `command_finished` is not itself a Send terminal close.
    pub async fn next_event(&mut self, timeout: Duration) -> Result<NativeEvent, HHError> {
        if let Some(event) = self.pending_events.pop_front() {
            return Ok(event);
        }
        self.read_transport_event(timeout).await
    }

    /// Transfer already received EventPort frames in FIFO order. A sink error
    /// leaves the rejected frame and all following frames in this runtime.
    /// Acceptance means only that the sink took ownership, not SQLite ACK.
    pub fn drain_buffered_events<F>(&mut self, mut accept: F) -> Result<usize, HHError>
    where
        F: FnMut(&NativeEvent) -> Result<(), HHError>,
    {
        let mut drained = 0;
        while let Some(event) = self.pending_events.front() {
            accept(event)?;
            self.pending_events.pop_front();
            drained += 1;
        }
        Ok(drained)
    }

    /// Read a single live EventPort frame and transfer it to the sink. Keep
    /// ownership of the frame locally until the sink acknowledges receipt.
    pub async fn receive_into<F>(
        &mut self,
        timeout: Duration,
        mut accept: F,
    ) -> Result<usize, HHError>
    where
        F: FnMut(&NativeEvent) -> Result<(), HHError>,
    {
        let drained = self.drain_buffered_events(&mut accept)?;
        if drained != 0 {
            return Ok(drained);
        }
        self.service_cancel(true).await?;
        let event = self.read_transport_event(timeout).await?;
        let observed = event.clone();
        self.buffer_event(event);
        let count = self.drain_buffered_events(accept)?;
        self.observe_cancel(&observed)?;
        Ok(count)
    }

    /// Correlate an actual command_finished/command_failed EventPort frame, not
    /// a Message Hub delivery ACK. Preserve ALL original EventPort events for
    /// the presentation/dispatcher owner in the same observed FIFO order.
    ///
    /// This is still not Session native closure proof or a Send seal.
    pub async fn execute_command(
        &mut self,
        command: &SessionCommand,
        deadline: Duration,
    ) -> Result<NativeCommandResult, HHError> {
        self.execute_command_inner(command, deadline, None).await
    }

    /// Stream each validated frame through the caller's single dispatcher
    /// lane while awaiting the Native command result. Existing buffered
    /// events are delivered first; a rejected event is not popped.
    pub async fn execute_command_with_events<F>(
        &mut self,
        command: &SessionCommand,
        deadline: Duration,
        mut accept: F,
    ) -> Result<NativeCommandResult, HHError>
    where
        F: FnMut(&NativeEvent) -> Result<(), HHError> + Send,
    {
        self.execute_command_with_pump(command, deadline, |event| match event {
            Some(event) => accept(event),
            None => Ok(()),
        })
        .await
    }

    /// The dispatcher also receives a tick before a live read. A quiet or
    /// long-running command cannot indefinitely defer its proven prefix.
    /// Ticks occur only between IPC commands, never cancel an in-flight read.
    pub async fn execute_command_with_pump<F>(
        &mut self,
        command: &SessionCommand,
        deadline: Duration,
        mut pump: F,
    ) -> Result<NativeCommandResult, HHError>
    where
        F: FnMut(Option<&NativeEvent>) -> Result<(), HHError> + Send,
    {
        self.drain_buffered_events(|event| pump(Some(event)))?;
        self.execute_command_inner(command, deadline, Some(&mut pump))
            .await
    }

    async fn execute_command_inner(
        &mut self,
        command: &SessionCommand,
        deadline: Duration,
        mut accept: Option<&mut EventPump<'_>>,
    ) -> Result<NativeCommandResult, HHError> {
        if deadline.is_zero() || deadline > Duration::from_secs(24 * 60 * 60) {
            return Err(fail(
                "execute_command",
                "validation_error",
                "Invalid bounded Native command deadline",
            ));
        }
        let command_id = command.command_id();
        let lifecycle_boundary = matches!(
            command,
            SessionCommand::RegisterSession { .. }
                | SessionCommand::CloseSession { .. }
                | SessionCommand::CancelSession { .. }
        );
        if self.cancel_requested() && !matches!(command, SessionCommand::CancelSession { .. }) {
            if matches!(command, SessionCommand::RegisterSession { .. }) && self.session_state == ResidentSessionState::Idle {
                // No command was dispatched; the idle resident remains reusable.
                self.registration_rejected = true;
            } else if self.session_state == ResidentSessionState::Registered {
                self.service_cancel(true).await?;
            }
            return Err(fail("execute_command", "cancelled", "Native cancellation requested before command dispatch"));
        }
        if self.cancel.is_some() {
            return Err(fail(
                "execute_command",
                "cancelled",
                "Native cancellation has already been submitted",
            ));
        }
        if matches!(command, SessionCommand::RegisterSession { .. }) {
            self.registration_rejected = false;
        }
        if matches!(command, SessionCommand::CancelSession { .. }) {
            self.cancel_attempt_id = Some(command_id);
            self.cancel = Some(PendingCancel {
                id: command_id,
                finished_event: false,
                finished_command: false,
            });
        }
        let submission = self.send_command(command).await;
        if matches!(command, SessionCommand::CancelSession { .. }) {
            if let Some(control) = &self.control {
                control.acknowledge_cancel(command_id, submission.as_ref().map(|_| command_id).map_err(Clone::clone));
            }
        }
        let hub_message_id = submission?;
        let expires = tokio::time::Instant::now() + deadline;
        let mut original_result = None;
        loop {
            if let Some(pump) = accept.as_deref_mut() {
                pump(None)?;
            }
            self.service_cancel(!lifecycle_boundary).await?;
            let remaining = expires.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(fail(
                    "execute_command",
                    "timeout",
                    "Native Session did not return a command result EventPort frame",
                ));
            }
            let next = self
                .read_transport_event(remaining.min(if accept.is_some() {
                    Duration::from_millis(500)
                } else {
                    Duration::from_secs(3)
                }))
                .await;
            let event = match next {
                Ok(event) => event,
                Err(error) if error.r#type == "timeout" => continue,
                Err(error) => return Err(error),
            };
            let result = if event.command_id == Some(command_id)
                && matches!(event.kind.as_str(), "command_finished" | "command_failed")
            {
                if event.kind == "command_failed" {
                    Some(Err(event.error.clone().unwrap_or_else(|| {
                        fail(
                            "execute_command",
                            "protocol_error",
                            "Native command_failed omitted its original HHError",
                        )
                    })))
                } else {
                    match (event.state.clone(), event.result.clone()) {
                        (Some(state), Some(result)) => Some(Ok(NativeCommandResult {
                            command_id,
                            state,
                            result,
                            hub_message_id: hub_message_id.clone(),
                        })),
                        _ => Some(Err(fail(
                            "execute_command",
                            "protocol_error",
                            "Native command_finished has no state/result",
                        ))),
                    }
                }
            } else if matches!(event.kind.as_str(), "runtime_failed" | "protocol_error") {
                Some(Err(event.error.clone().unwrap_or_else(|| {
                    fail(
                        "execute_command",
                        "protocol_error",
                        "Native runtime fatal EventPort omitted error",
                    )
                })))
            } else {
                None
            };
            // The original JS session layer exposes the same EventPort event
            // to streams while independently resolving its command waiter.
            let observed = event.clone();
            self.buffer_event(event);
            if let Some(sink) = accept.as_deref_mut() {
                self.drain_buffered_events(|event| sink(Some(event)))?;
            }
            self.observe_cancel(&observed)?;
            if let Some(result) = result {
                if matches!(observed.kind.as_str(), "runtime_failed" | "protocol_error") {
                    self.session_state = ResidentSessionState::Uncertain;
                    return result;
                }
                if self.cancel.is_some() && !matches!(command, SessionCommand::CancelSession { .. })
                {
                    original_result = Some(result);
                } else {
                    // Native's matching RegisterSession failure reports the
                    // actual Runtime::state_name(). Only "unregistered" is
                    // definite non-allocation, never a transport error.
                    if matches!(command, SessionCommand::RegisterSession { .. })
                        && result.is_err()
                        && observed.kind == "command_failed"
                        && observed.command_id == Some(command_id)
                        && observed.data["command"] == "register_session"
                        && crate::native_session::uint64_value(&observed.data["opcode"]) == Some(1)
                        && observed.data["state"] == "unregistered"
                    {
                        self.registration_rejected = true;
                        self.session_state = ResidentSessionState::Idle;
                    }
                    if let Ok(ref receipt) = result {
                        match command {
                            SessionCommand::RegisterSession { .. }
                                if receipt.state == "request"
                                    && receipt.result["state"] == "request" =>
                            {
                                self.session_state = ResidentSessionState::Registered
                            }
                            SessionCommand::CloseSession { .. }
                                if receipt.state == "closed"
                                    && receipt.result["history"].is_array() =>
                            {
                                self.session_state = ResidentSessionState::Idle
                            }
                            _ => {}
                        }
                    }
                    return result;
                }
            }
            if self.cancellation_confirmed() && original_result.is_some() {
                return Err(fail(
                    "execute_command",
                    "cancelled",
                    "Native Session cancelled and closed",
                ));
            }
        }
    }

    fn buffer_event(&mut self, event: NativeEvent) {
        self.pending_events.push_back(event);
    }

    async fn read_transport_event(&mut self, timeout: Duration) -> Result<NativeEvent, HHError> {
        // Let the sole reader finish its receive. Native may have already
        // delivered EventPort data to the Hub before exiting. The independent
        // process observer publishes exit without abandoning the receive.
        let bytes = match self.hub.receive_application(timeout).await {
            Ok(bytes) => bytes,
            Err(cause) => {
                if let Some(Ok(status)) = self.process.observed() {
                    self.session_state = ResidentSessionState::Uncertain;
                    let mut error = process_exited(self.child_pid, status);
                    error.causes.push(cause);
                    return Err(error);
                }
                return Err(cause);
            }
        };
        let raw = native_cbor::decode(&bytes)?;
        let event = parse_event(&raw)?;
        if matches!(event.kind.as_str(), "command_finished" | "command_failed") {
            if let Some(id) = event.command_id {
                self.unresolved_commands.remove(&id);
            }
        }
        if matches!(event.kind.as_str(), "runtime_failed" | "protocol_error") {
            self.session_state = ResidentSessionState::Uncertain;
        }
        Ok(event)
    }

    /// Only a process observation. Returning `Ok(None)` means the child still
    /// runs, NOT that its Native Session has been closed.
    pub fn observed_process_exit(&mut self) -> Result<Option<i32>, HHError> {
        self.process.observed().transpose().map(|status| status.map(|s| s.code().unwrap_or(-1)))
    }
    pub(crate) fn confirmed_exit_error(&self) -> Result<Option<HHError>, HHError> {
        self.process.observed().transpose().map(|status| status.map(|s| process_exited(self.child_pid, s)))
    }

    /// Once OS exit is confirmed, preserve buffered and Hub client-delivered
    /// frames. The native client Receive timeout proves its inbox was empty
    /// at that instant; it cannot prove recovery of events in a dead producer
    /// or across a failed transport. Do not treat a Rust transport deadline
    /// as an empty receive, and never use this drain as Native close proof.
    pub(crate) async fn drain_after_process_exit<F>(&mut self, mut accept: F) -> Result<(), HHError>
    where F: FnMut(&NativeEvent) -> Result<(), HHError> {
        if !matches!(self.process.observed(), Some(Ok(_))) { return Ok(()); }
        self.drain_buffered_events(&mut accept)?;
        loop {
            match self.read_transport_event(Duration::from_millis(250)).await {
                Ok(event) => {
                    self.buffer_event(event);
                    self.drain_buffered_events(&mut accept)?;
                }
                Err(e) if e.r#type == "process_error" && e.causes.first().is_some_and(|c| c.source == "message_hub" && c.operation == "receive" && c.r#type == "timeout") => return Ok(()),
                Err(e) => return Err(e),
            }
        }
    }

    /// A cancellation submitted while the request owner was between
    /// commands is still drained by the same EventPort lane.
    pub async fn await_cancel_with_events<F>(
        &mut self,
        deadline: Duration,
        mut accept: F,
    ) -> Result<(), HHError>
    where
        F: FnMut(&NativeEvent) -> Result<(), HHError>,
    {
        if self.cancel.is_none() {
            return Err(fail(
                "cancel_session",
                "state_error",
                "No cancellation submitted",
            ));
        }
        let expires = tokio::time::Instant::now() + deadline;
        while !self.cancellation_confirmed() {
            let left = expires.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                return Err(fail(
                    "cancel_session",
                    "timeout",
                    "Native cancellation closure unconfirmed",
                ));
            }
            match self
                .receive_into(left.min(Duration::from_millis(250)), &mut accept)
                .await
            {
                Ok(_) => {}
                Err(e) if e.r#type == "timeout" => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    /// Original explicit transport shutdown after a proven closed Session.
    /// A delivered sentinel plus real zero exit is the resident-process
    /// receipt. Do not equate process exit with prior Session success.
    pub async fn shutdown_resident(&mut self, deadline: Duration) -> Result<(), HHError> {
        if !self.reusable()? || deadline.is_zero() || deadline > Duration::from_secs(60) {
            return Err(fail(
                "close_runtime",
                "state_error",
                "Resident is not eligible for graceful shutdown",
            ));
        }
        self.end_control_lease();
        let id = self.hub.send_shutdown().await?;
        let expires = tokio::time::Instant::now() + deadline;
        loop {
            match self.hub.delivery_status(&id) {
                Some(HubDeliveryStatus::Delivered) => break,
                Some(HubDeliveryStatus::Failed | HubDeliveryStatus::Unconfirmed) => {
                    return Err(fail(
                        "close_runtime",
                        "dependency_error",
                        "Shutdown delivery unconfirmed",
                    ))
                }
                _ => {}
            }
            let left = expires.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                return Err(fail(
                    "close_runtime",
                    "timeout",
                    "Shutdown receipt timed out",
                ));
            }
            match self.hub.receive(left.min(Duration::from_millis(250))).await {
                Ok(HubReceive::Receipt { .. }) => {}
                Ok(HubReceive::Data(_)) => {
                    return Err(fail(
                        "close_runtime",
                        "protocol_error",
                        "Unexpected undrained Session event during resident shutdown",
                    ))
                }
                Err(e) if e.r#type == "timeout" => {}
                Err(e) => return Err(e),
            }
        }
        let left = expires.saturating_duration_since(tokio::time::Instant::now());
        let status = tokio::time::timeout(left, self.process.wait())
            .await
            .map_err(|_| fail("close_runtime", "timeout", "Resident did not exit"))??;
        self.hub.stop();
        if !status.success() {
            return Err(fail(
                "close_runtime",
                "process_error",
                "Resident exited unsuccessfully",
            ));
        }
        Ok(())
    }

    /// Force-stop only this owned child and Hub. Not graceful Native close
    /// proof and never eligible to record a Send seal.
    pub async fn force_terminate_owned(&mut self) -> Result<(), HHError> {
        self.hub.stop();
        self.process.terminate();
        self.process.wait().await?;
        Ok(())
    }

    fn ensure_running(&mut self) -> Result<(), HHError> {
        if let Some(status) = self.process.observed() {
            let mut error = process_exited(self.child_pid, status?);
            let tail = self.stderr.lock().map_err(|_| {
                fail(
                    "runtime_process",
                    "state_error",
                    "Runtime stderr lock poisoned",
                )
            })?;
            if !tail.is_empty() {
                error.data.push(JsonValue::String(
                    String::from_utf8_lossy(&tail).into_owned(),
                ));
            }
            return Err(error);
        }
        Ok(())
    }
}
impl Drop for NativeRuntime {
    fn drop(&mut self) {
        // Tokio Child.kill_on_drop is set. This belongs only to OUR child PID.
        self.process.terminate();
        self.hub.stop();
        self.stderr_reader.abort();
    }
}

type EventPump<'a> = dyn FnMut(Option<&NativeEvent>) -> Result<(), HHError> + Send + 'a;

fn fail(operation: &str, kind: &str, message: &str) -> HHError {
    HHError::new("native_session_runtime", operation, kind, message)
}
fn with_io(operation: &str, error: std::io::Error) -> HHError {
    let mut failure = fail(operation, "system_error", &error.to_string());
    if let Some(code) = error.raw_os_error() {
        failure.data.push(JsonValue::integer(i64::from(code)));
    }
    failure
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn owned_process_notifies_real_os_exit_and_replays_status() {
        #[cfg(windows)]
        let mut command = { let mut c = Command::new("cmd.exe"); c.args(["/d", "/c", "exit", "/b", "37"]); c };
        #[cfg(not(windows))]
        let mut command = { let mut c = Command::new("sh"); c.args(["-c", "exit 37"]); c };
        let child = command.kill_on_drop(true).spawn().unwrap();
        let pid = child.id().unwrap();
        let process = OwnedProcess::new(child);
        let (first, second) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(process.wait(), process.wait())
        }).await.unwrap();
        let status = first.unwrap();
        assert_eq!(status.code(), Some(37));
        assert_eq!(second.unwrap(), status);
        assert_eq!(process.observed().unwrap().unwrap(), status);
        let error = process_exited(pid, status);
        let wire: Value = serde_json::from_str(&error.to_json()).unwrap();
        assert_eq!(wire["data"][0]["processId"], pid);
        assert_eq!(wire["data"][0]["exitCode"], 37);
    }

    #[tokio::test]
    async fn real_native_exit_before_ready_when_executable_provided() {
        let Some(executable) = std::env::var_os("HH_G4_NATIVE_EXE") else { return; };
        let result = tokio::time::timeout(Duration::from_secs(15), NativeRuntime::open(
            Path::new(&executable), HubTransportLayout::Multicall,
            &[OsString::from("--"), OsString::from("invalid_fixture_command")],
        )).await.expect("process exit must wake ready wait");
        let Err(error) = result else { panic!("invalid command unexpectedly became ready") };
        assert_eq!(error.operation, "runtime_process", "{error:?}");
        assert_eq!(error.r#type, "process_error");
        let wire: Value = serde_json::from_str(&error.to_json()).unwrap();
        assert!(wire["data"][0]["processId"].as_u64().unwrap() > 0);
    }

    /// Direct source-built C++ Session V2 startup through real Rust-owned Hub
    /// and EventPort, gated by explicit opt-in. It must never affect frozen
    /// G2/G3 fixtures or any other live Native process.
    #[tokio::test]
    async fn real_native_session_v2_ready_event_when_executable_provided() {
        let Some(executable) = std::env::var_os("HH_G4_NATIVE_EXE") else {
            return;
        };
        let executable = Path::new(&executable);
        let arguments = [OsString::from("--"), OsString::from("session_runtime_v2")];
        let mut runtime = tokio::time::timeout(
            Duration::from_secs(25),
            NativeRuntime::open(executable, HubTransportLayout::Multicall, &arguments),
        )
        .await
        .expect("real Session V2 startup exceeded 25s")
        .expect("real Native Session V2 runtime must produce ready");
        assert_eq!(runtime.ready_event().kind, "ready");
        assert_eq!(runtime.ready_event().protocol_version, Some(5));
        assert_eq!(
            runtime.ready_event().data["process_id"],
            u64::from(runtime.child_pid())
        );
        assert_eq!(runtime.observed_process_exit().unwrap(), None);
        // Request-status before any Session registration is deliberately
        // invalid. Its command_failed event proves REAL native command
        // decoding, EventPort forwarding and command ID correlation without
        // starting model/provider work or manufacturing Session closure.
        let failed = runtime
            .execute_command(
                &SessionCommand::RequestStatus { command_id: 1 },
                Duration::from_secs(8),
            )
            .await
            .expect_err("RequestStatus without Session registration MUST fail");
        assert_ne!(failed.r#type, "timeout");
        assert_ne!(failed.r#type, "protocol_error");
        // Even though execute_command correlated the failure, the original
        // immutable EventPort must remain visible to the dispatcher owner.
        let command_result = runtime
            .next_event(Duration::from_secs(3))
            .await
            .expect("original command_failed remains in presentation FIFO");
        assert_eq!(command_result.command_id, Some(1));
        assert_eq!(command_result.kind, "command_failed");
        assert_eq!(command_result.event_type, "command_failed");
        assert!(
            command_result.error.is_some(),
            "Native failure must preserve HHError"
        );
        assert_eq!(command_result.error.as_ref().unwrap().r#type, failed.r#type);
        // The stream sink rejects an actual native command result. Its
        // ownership must remain in the FIFO until a later successful drain.
        let rejected = runtime
            .execute_command_with_events(
                &SessionCommand::RequestStatus { command_id: 2 },
                Duration::from_secs(8),
                |_| {
                    Err(fail(
                        "test_sink",
                        "storage_error",
                        "Injected sink rejection",
                    ))
                },
            )
            .await
            .expect_err("dispatcher rejection must propagate");
        assert_eq!(rejected.operation, "test_sink");
        let mut observed = Vec::new();
        assert!(
            runtime
                .drain_buffered_events(|event| {
                    observed.push(event.clone());
                    Ok(())
                })
                .unwrap()
                > 0
        );
        assert!(observed.iter().any(|event| {
            event.command_id == Some(2) && event.kind == "command_failed" && event.error.is_some()
        }));
        assert_eq!(runtime.drain_buffered_events(|_| Ok(())).unwrap(), 0);
        // Cancel arriving before RegisterSession must leave the resident idle
        // and must not consume a Native command identity or dispatch work.
        let _control = runtime.new_control_lease();
        let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        runtime.bind_cancel_intent(flag);
        let next_id = runtime.next_command_id().unwrap();
        let cancelled = runtime.execute_command(
            &SessionCommand::RegisterSession { command_id: next_id, config: serde_json::json!({}) },
            Duration::from_secs(8),
        ).await.expect_err("cancelled registration must not be dispatched");
        assert_eq!(cancelled.r#type, "cancelled");
        assert!(runtime.registration_rejected());
        assert!(runtime.reusable().unwrap());
        let blocked = runtime.send_command(&SessionCommand::RequestStatus { command_id: next_id })
            .await.expect_err("no ordinary command may follow cancellation intent");
        assert_eq!(blocked.r#type, "cancelled");
        assert_eq!(runtime.next_command_id().unwrap(), next_id);
        assert!(runtime.unresolved_commands.is_empty());
        runtime.end_control_lease();
        // Kill only this test-owned runtime; this is NOT graceful closure proof.
        runtime
            .force_terminate_owned()
            .await
            .expect("terminate owned C++ child");
    }
}
