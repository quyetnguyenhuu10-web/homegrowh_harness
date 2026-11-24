//! Physical Chat-local runtime registration. The endpoint is supplied by a
//! trusted local Hub owner, not by Root. Registration does not prove persistence
//! or producer completion.
use super::{
    local_config::ChatLocalConfig,
    mcp_manager::{McpManager, McpPeer},
    presentation::PresentationOwner,
    terminal_delta_pump::{PresentationTerminalAdapter, TerminalDeltaPump},
    terminal_native_owner::RegisteredTerminalInbox,
    tool_dispatch_policy::LocalToolRoute,
    workspace_events::WorkspaceEvents,
};
use crate::dependencies::{
    desktop_session_terminal_inbox::{InboxLimits, TerminalDeltaInbox},
    error_contract::{HhError, WireHhError},
    json_wire::WireValue as W,
    native_mcp_peer::{NativeMcpPeer, NativeMcpPeerOptions},
    native_message_hub_owner::NativeMessageHubOwner,
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio::{
    sync::{Mutex, oneshot},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

type R<T> = Result<T, WireHhError>;
type Pump = TerminalDeltaPump<PresentationTerminalAdapter>;
#[derive(Default)]
struct CloseState {
    result: Option<R<()>>,
    errors: Vec<WireHhError>,
    mcp_closed: bool,
    inbox_closed: bool,
}
fn fault(msg: &str) -> WireHhError {
    HhError::new("chat_workspace", "runtime_transport", "unavailable", msg).into()
}
fn report(events: &dyn WorkspaceEvents, error: &WireHhError) {
    let _ = events.emit("workspace_error", error_value(error));
}
fn error_value(error: &WireHhError) -> W {
    W::Object(
        [
            ("source".into(), W::String(error.source.clone())),
            ("operation".into(), W::String(error.operation.clone())),
            ("type".into(), W::String(error.kind.clone())),
            ("message".into(), W::String(error.message.clone())),
            ("data".into(), W::Array(error.data.clone())),
            (
                "causes".into(),
                W::Array(error.causes.iter().map(error_value).collect()),
            ),
        ]
        .into_iter()
        .collect(),
    )
}
pub struct WorkspaceTransport {
    pub mcp: Arc<McpManager>,
    hub: Option<NativeMessageHubOwner>,
    inbox: TerminalDeltaInbox,
    stop: CancellationToken,
    reader: Mutex<Option<JoinHandle<Result<(), HhError>>>>,
    pump: Mutex<Option<(Arc<Pump>, JoinHandle<R<()>>)>>,
    live: Arc<AtomicBool>,
    pump_live: Arc<AtomicBool>,
    close_state: Mutex<CloseState>,
}
impl WorkspaceTransport {
    pub async fn register(
        local: &ChatLocalConfig,
        endpoint: String,
        events: Arc<dyn WorkspaceEvents>,
    ) -> R<Arc<Self>> {
        Self::register_inner(local, endpoint, events, None).await
    }
    /// Own the actual local Hub process. Neither Root nor the renderer
    /// supplies this address or controls the server's lifetime.
    pub async fn register_owned(
        local: &ChatLocalConfig,
        events: Arc<dyn WorkspaceEvents>,
    ) -> R<Arc<Self>> {
        let hub = NativeMessageHubOwner::start(&local.native_executable).await?;
        let endpoint = hub.endpoint().to_owned();
        Self::register_inner(local, endpoint, events, Some(hub)).await
    }
    async fn register_inner(
        local: &ChatLocalConfig,
        endpoint: String,
        events: Arc<dyn WorkspaceEvents>,
        hub: Option<NativeMessageHubOwner>,
    ) -> R<Arc<Self>> {
        let result = Self::register_inboxes(local, endpoint, events).await;
        let mut transport = match result {
            Ok(transport) => transport,
            Err(mut error) => {
                if let Some(hub) = hub {
                    if let Err(cleanup) = hub.close().await {
                        error.causes.push(cleanup.into());
                    }
                }
                return Err(error);
            }
        };
        transport.hub = hub;
        Ok(Arc::new(transport))
    }
    async fn register_inboxes(
        local: &ChatLocalConfig,
        endpoint: String,
        events: Arc<dyn WorkspaceEvents>,
    ) -> R<Self> {
        let inbox = TerminalDeltaInbox::new(endpoint.clone(), None, None, InboxLimits::default())?;
        // register returns only after the actual Hub command result.
        let registered = RegisteredTerminalInbox::connect_direct(inbox.clone()).await?;
        let stop = CancellationToken::new();
        // If the caller cancels during MCP startup, wake the actual Terminal
        // receive owner. No detached registration remains indefinitely.
        let registration_guard = stop.clone().drop_guard();
        let reader_stop = stop.clone();
        let live = Arc::new(AtomicBool::new(true));
        let reader_live = live.clone();
        let report_events = events.clone();
        let reader = tokio::spawn(async move {
            let result = registered.run(reader_stop).await;
            reader_live.store(false, Ordering::Release);
            if let Err(e) = &result {
                report(report_events.as_ref(), &e.clone().into());
            }
            result
        });
        let catalog = events.clone();
        let errors = events.clone();
        let executable = local.native_executable.clone();
        let mcp = McpManager::open(
            local.mcp_config_path.clone(),
            Arc::new(move |value| {
                catalog.emit("mcp_catalog", value.into()).map_err(|e| {
                    // Preserve actual observer error as data at the serde boundary.
                    let mut error = HhError::new(
                        "desktop_mcp",
                        "publish",
                        "observer_error",
                        "MCP catalog observer failed",
                    );
                    if let Ok(value) = serde_json::to_value(e) {
                        error.data.push(value);
                    }
                    error
                })
            }),
            Arc::new(move |error| report(errors.as_ref(), &error.into())),
            move |on_event, on_error| async move {
                let peer = NativeMcpPeer::start(NativeMcpPeerOptions {
                    endpoint,
                    executable,
                    arguments: None,
                    on_event,
                    on_error,
                })
                .await?;
                Ok(Arc::new(peer) as Arc<dyn McpPeer>)
            },
        )
        .await;
        let mcp = match mcp {
            Ok(mcp) => mcp,
            Err(e) => {
                stop.cancel();
                let mut error: WireHhError = e.into();
                match reader.await {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => error.causes.push(e.into()),
                    Err(e) => error.causes.push(
                        HhError::from_std_error("chat_workspace", "runtime_transport", &e).into(),
                    ),
                }
                return Err(error);
            }
        };
        registration_guard.disarm();
        Ok(Self {
            mcp,
            hub: None,
            inbox,
            stop,
            reader: Mutex::new(Some(reader)),
            pump: Mutex::new(None),
            live,
            pump_live: Arc::new(AtomicBool::new(false)),
            close_state: Mutex::new(CloseState::default()),
        })
    }
    pub fn terminal_route(&self) -> LocalToolRoute {
        LocalToolRoute {
            endpoint: self.inbox.endpoint.clone(),
            address: self.inbox.address.clone(),
        }
    }
    pub async fn start_pump(
        &self,
        presentation: Arc<PresentationOwner>,
        events: Arc<dyn WorkspaceEvents>,
    ) -> R<()> {
        let mut slot = self.pump.lock().await;
        if !self.live.load(Ordering::Acquire) {
            return Err(fault("Terminal transport is closing"));
        }
        if slot.is_some() {
            return Err(fault("Terminal presentation pump already started"));
        }
        let report_events = events.clone();
        let pump = Arc::new(TerminalDeltaPump::new(
            self.inbox.clone(),
            PresentationTerminalAdapter::new(presentation, move |error| {
                report(report_events.as_ref(), error)
            }),
        ));
        let task_pump = pump.clone();
        let running = self.pump_live.clone();
        let (tx, rx) = oneshot::channel();
        self.pump_live.store(true, Ordering::Release);
        let task = tokio::spawn(async move {
            let result = task_pump.run_with_ready(Some(tx)).await;
            running.store(false, Ordering::Release);
            if let Err(e) = &result {
                report(events.as_ref(), e);
            }
            result
        });
        *slot = Some((pump, task));
        rx.await
            .map_err(|e| HhError::from_std_error("chat_workspace", "terminal_pump_start", &e))?;
        self.check_ready()
    }
    pub fn check_ready(&self) -> R<()> {
        if let Some(hub) = &self.hub {
            hub.check_ready()?;
        }
        self.mcp.check_ready()?;
        if let Some(e) = self.inbox.failure()? {
            return Err(e.into());
        }
        if !self.live.load(Ordering::Acquire) || !self.pump_live.load(Ordering::Acquire) {
            return Err(fault("Chat-local Native terminal transport is not ready"));
        }
        Ok(())
    }
    /// Runtime disposal only. An absent Native producer frontier still forbids
    /// certifying conversation drain; the pump reports missing proof for lanes.
    pub async fn close(&self) -> R<()> {
        let mut close = self.close_state.lock().await;
        if let Some(result) = close.result.as_ref() {
            return result.clone();
        }
        self.live.store(false, Ordering::Release);
        {
            // Await the stored handle by reference. Dropping an individual
            // close caller cannot detach the pump or forget its outcome.
            let mut slot = self.pump.lock().await;
            if let Some((pump, task)) = slot.as_mut() {
                pump.request_stop();
                match task.await {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => close.errors.push(e),
                    Err(e) => close.errors.push(
                        HhError::from_std_error("chat_workspace", "terminal_pump_close", &e).into(),
                    ),
                }
                slot.take();
            }
        }
        if !close.mcp_closed {
            if let Err(e) = self.mcp.close().await {
                close.errors.push(e.into());
            }
            close.mcp_closed = true;
        }
        self.stop.cancel();
        {
            let mut slot = self.reader.lock().await;
            if let Some(task) = slot.as_mut() {
                match task.await {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => close.errors.push(e.into()),
                    Err(e) => close.errors.push(
                        HhError::from_std_error("chat_workspace", "terminal_inbox_close", &e)
                            .into(),
                    ),
                }
                slot.take();
            }
        }
        // Ingress may have raced the stop; never treat its local emptiness as
        // producer completion. The present v1 protocol has no frontier.
        if !close.inbox_closed {
            match self.inbox.observed() {
                Ok(lanes) => {
                    for (id, proof) in lanes {
                        if proof.is_none() {
                            close.errors.push(
                                super::terminal_delta_pump::missing_producer_proof(&id).into(),
                            );
                        }
                    }
                }
                Err(e) => close.errors.push(e.into()),
            }
            if let Err(e) = self.inbox.close() {
                close.errors.push(e.into());
            }
            close.inbox_closed = true;
        }
        // All Hub clients and pump owners have settled before server EOF.
        if let Some(hub) = &self.hub {
            if let Err(e) = hub.close().await {
                close.errors.push(e.into());
            }
        }
        let result = if close.errors.is_empty() {
            Ok(())
        } else {
            let mut error = fault("Chat-local runtime cleanup failed");
            error.causes = std::mem::take(&mut close.errors);
            Err(error)
        };
        close.result = Some(result.clone());
        result
    }
}
impl Drop for WorkspaceTransport {
    fn drop(&mut self) {
        self.stop.cancel();
        if let Some((pump, _)) = self.pump.get_mut().as_ref() {
            pump.request_stop();
        }
    }
}
