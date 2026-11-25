//! External Native terminal route owner. The current Native delta protocol
//! has no ordered producer barrier; shutdown acknowledgement alone cannot
//! authorize conversation deletion.
use crate::backend::{
    terminal_command::{
        DirectTerminalConnector, TerminalCommandConnector, TerminalCommandHub,
        TerminalCommandInput, run_chat_terminal_command,
    },
    terminal_delta_pump::missing_producer_proof,
    terminal_reply_assembler::CborValue,
};
use crate::dependencies::{
    desktop_session_terminal_inbox::{TerminalDeltaInbox, decode_terminal_delta},
    error_contract::HhError,
    message_hub_channel::HubClient,
};
use tokio_util::sync::CancellationToken;

fn fault(message: &str) -> HhError {
    HhError::new(
        "chat_workspace",
        "terminal_delta",
        "protocol_error",
        message,
    )
}
fn combine<T>(result: Result<T, HhError>, cleanup: Result<(), HhError>) -> Result<T, HhError> {
    match (result, cleanup) {
        (Ok(v), Ok(())) => Ok(v),
        (Err(e), Ok(())) | (Ok(_), Err(e)) => Err(e),
        (Err(e), Err(c)) => Err(HhError::aggregate(
            "chat_workspace",
            "terminal_delta",
            "Terminal transport operation and cleanup failed",
            vec![],
            vec![e, c],
        )),
    }
}
pub struct RegisteredTerminalInbox<H> {
    hub: H,
    handle: String,
    generation: u64,
    inbox: TerminalDeltaInbox,
}
impl RegisteredTerminalInbox<HubClient> {
    pub async fn connect_direct(inbox: TerminalDeltaInbox) -> Result<Self, HhError> {
        let hub = DirectTerminalConnector.connect(&inbox.endpoint, "").await?;
        Self::register(hub, inbox).await
    }
    pub async fn reconnect_direct(inbox: TerminalDeltaInbox) -> Result<Self, HhError> {
        let endpoint = inbox.endpoint.clone();
        let hub = DirectTerminalConnector.connect(&endpoint, "").await?;
        Self::reconnect(hub, inbox, &endpoint).await
    }
}
impl<H: TerminalCommandHub> RegisteredTerminalInbox<H> {
    /// Complete real external registration before publishing address/endpoint.
    pub async fn register(mut hub: H, inbox: TerminalDeltaInbox) -> Result<Self, HhError> {
        let registration = async {
            let handle = hub.register(&inbox.address).await?;
            let generation = inbox.start_registered()?;
            Ok((handle, generation))
        }
        .await;
        match registration {
            Ok((handle, generation)) => Ok(Self {
                hub,
                handle,
                generation,
                inbox,
            }),
            Err(e) => combine(Err(e), hub.close_join().await),
        }
    }
    /// Only after the previous receive owner has been joined. No implied replay.
    pub async fn reconnect(
        mut hub: H,
        inbox: TerminalDeltaInbox,
        endpoint: &str,
    ) -> Result<Self, HhError> {
        if endpoint != inbox.endpoint {
            return combine(
                Err(fault(
                    "Reconnect requires a live worker set and the same endpoint",
                )),
                hub.close_join().await,
            );
        }
        let registration = async {
            let handle = hub.register(&inbox.address).await?;
            let generation = inbox.reconnect_registered(endpoint)?;
            Ok((handle, generation))
        }
        .await;
        match registration {
            Ok((handle, generation)) => Ok(Self {
                hub,
                handle,
                generation,
                inbox,
            }),
            Err(e) => combine(Err(e), hub.close_join().await),
        }
    }
    /// Run in the physical owner task. Cancellation closes and joins the Hub;
    /// it is transport cleanup, not producer drain certification.
    pub async fn run(mut self, stop: CancellationToken) -> Result<(), HhError> {
        let result: Result<(), HhError> = async {
            loop {
                let message = tokio::select! {
                    biased;
                    _=stop.cancelled()=>return Ok(()),
                    message=self.hub.receive(&self.handle)=>message?,
                };
                if message.kind == "data" {
                    if message.address != self.inbox.address || message.message_id.is_empty() {
                        let mut error = fault("Uncorrelated native terminal delta Hub message");
                        error.data.push(serde_json::json!({"address":message.address,"message_id":message.message_id,"expected_address":self.inbox.address}));
                        return Err(error);
                    }
                    let mut changed = self.inbox.subscribe();
                    let mut frame = decode_terminal_delta(&message.payload)?;
                    // Hub already handed us this message. Keep exactly one
                    // pending frame until local admission succeeds; no next
                    // receive and no duplicate enqueue on pressure.
                    loop {
                        match self.inbox.try_enqueue(self.generation, frame)? {
                            None => break,
                            Some(pending) => frame = pending,
                        }
                        tokio::select! {
                            biased;
                            _=stop.cancelled()=>return Err(fault("Terminal receive cancelled with unaccepted frame")),
                            result=changed.changed()=>result.map_err(|_| fault("Terminal inbox notification channel closed"))?,
                        }
                    }
                }
            }
        }
        .await;
        // Even explicit cancellation invalidates continuity for outstanding
        // waiters. Do not let a disconnected receive lane imply successful drain.
        let evidence_failure = result
            .clone()
            .err()
            .unwrap_or_else(|| fault("Terminal delta transport closed before authoritative drain"));
        let marked = self.inbox.fail_transport(self.generation, evidence_failure);
        let cleanup = self.hub.close_join().await;
        combine(combine(result, marked), cleanup)
    }
}
/// Perform the currently supported real Native shutdown request, preserving
/// native failure. A positive Native stopped reply is still missing the
/// mandatory cross-lane producer/worker/persistence/ACK frontier.
pub async fn shutdown_current_native<C: TerminalCommandConnector>(
    input: &TerminalCommandInput,
    connector: &C,
) -> Result<(), HhError> {
    if input
        .plan
        .get("operation")
        .and_then(serde_json::Value::as_str)
        != Some("terminal_shutdown")
    {
        return Err(fault(
            "Terminal shutdown requires the shutdown control plan",
        ));
    }
    let reply = run_chat_terminal_command(input, connector).await?;
    if reply
        .value
        .as_ref()
        .and_then(|v| v.get("stopped"))
        .and_then(CborValue::boolean)
        != Some(true)
    {
        return Err(fault("Native terminal shutdown did not confirm stopped"));
    }
    Err(missing_producer_proof(&input.conversation_id))
}
