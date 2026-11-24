//! Chat-owned MCP catalog and persistent connection-choice owner.
//! Native replies, not Hub transport acknowledgements, authorize connection changes.
use crate::dependencies::{error_contract::HhError, mcp_config};
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

type R<T> = Result<T, HhError>;
pub type McpEvent = Arc<dyn Fn(Value) + Send + Sync>;
pub type McpError = Arc<dyn Fn(HhError) + Send + Sync>;
pub type McpCatalogObserver = Arc<dyn Fn(Value) -> R<()> + Send + Sync>;

fn fault(operation: &str, message: &str, data: Vec<Value>) -> HhError {
    let mut e = HhError::new("desktop_mcp", operation, "validation_error", message);
    e.data = data;
    e
}

/// The concrete Native peer implements this boundary; test doubles cannot
/// supply a production registration or a physical receipt.
pub trait McpPeer: Send + Sync {
    fn request<'a>(&'a self, method: &'a str, fields: Value) -> BoxFuture<'a, R<Value>>;
    fn close(&self) -> BoxFuture<'_, R<()>>;
    fn check_ready(&self) -> R<()>;
    fn route(&self) -> super::tool_dispatch_policy::LocalToolRoute;
}

impl McpPeer for crate::dependencies::native_mcp_peer::NativeMcpPeer {
    fn request<'a>(&'a self, method: &'a str, fields: Value) -> BoxFuture<'a, R<Value>> {
        Box::pin(self.request(method, fields))
    }
    fn close(&self) -> BoxFuture<'_, R<()>> {
        Box::pin(self.close())
    }
    fn check_ready(&self) -> R<()> {
        self.check_ready()
    }
    fn route(&self) -> super::tool_dispatch_policy::LocalToolRoute {
        super::tool_dispatch_policy::LocalToolRoute {
            endpoint: self.route.endpoint.clone(),
            address: self.route.address.clone(),
        }
    }
}

struct State {
    document: toml::Table,
    connected: HashSet<String>,
    generations: HashMap<String, String>,
    revision: u64,
    restored: bool,
    closing: bool,
    closed: bool,
    uncertain: bool,
}

struct Shared {
    state: Mutex<State>,
    catalog: McpCatalogObserver,
    error: McpError,
}
/// Caller cancellation after Native admission cannot imply rollback. Fence
/// further mutations and Send admission until this manager is closed.
struct MutationGuard<'a> {
    shared: &'a Shared,
    complete: bool,
}
impl Drop for MutationGuard<'_> {
    fn drop(&mut self) {
        if !self.complete {
            if let Ok(mut state) = self.shared.lock() {
                state.uncertain = true;
            }
        }
    }
}

impl Shared {
    fn lock(&self) -> R<MutexGuard<'_, State>> {
        self.state
            .lock()
            .map_err(|_| fault("request", "MCP state poisoned", vec![]))
    }
    fn snapshot(s: &State) -> R<Value> {
        Ok(json!({"revision":s.revision,"servers":mcp_config::catalog(&s.document,&s.connected)?}))
    }
    fn next(s: &mut State) -> R<Value> {
        s.revision = s
            .revision
            .checked_add(1)
            .ok_or_else(|| fault("request", "MCP catalog revision exhausted", vec![]))?;
        Self::snapshot(s)
    }
    fn publish(&self, s: &mut State) -> R<Value> {
        // Serialize publication with native event updates so observers cannot
        // receive a later revision followed by an earlier one. Observers must
        // not synchronously reenter the owner.
        let value = Self::next(s)?;
        (self.catalog)(value.clone())?;
        Ok(value)
    }
    fn event(&self, event: Value) -> R<()> {
        let mut s = self.lock()?;
        if s.closing {
            return Ok(());
        }
        match event.get("type").and_then(Value::as_str) {
            Some("error") => {
                let e = event
                    .get("error")
                    .cloned()
                    .and_then(|e| HhError::from_wire(e).ok())
                    .unwrap_or_else(|| {
                        fault(
                            "receive",
                            "MCP service returned an invalid error",
                            vec![event],
                        )
                    });
                drop(s);
                (self.error)(e);
            }
            Some("closed") => {
                s.connected.clear();
                s.generations.clear();
                self.publish(&mut s)?;
            }
            Some("state") if event.get("server").is_some_and(Value::is_object) => {
                let server = &event["server"];
                let (Some(id), Some(connected), Some(generation)) = (
                    server["id"].as_str(),
                    server["connected"].as_bool(),
                    server["generation"].as_str(),
                ) else {
                    return Err(fault(
                        "receive",
                        "Invalid MCP connection state",
                        vec![event],
                    ));
                };
                let before = s.connected.contains(id);
                let prior_generation = s.generations.get(id).cloned();
                if connected {
                    s.connected.insert(id.to_owned());
                    s.generations.insert(id.to_owned(), generation.to_owned());
                } else if prior_generation.as_deref().is_none_or(|g| g == generation) {
                    s.connected.remove(id);
                }
                if before != s.connected.contains(id)
                    || prior_generation.as_ref() != s.generations.get(id)
                {
                    self.publish(&mut s)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
}

pub struct McpManager {
    path: PathBuf,
    shared: Arc<Shared>,
    serial: AsyncMutex<()>,
    peer: Arc<dyn McpPeer>,
}

fn entries(doc: &toml::Table) -> R<&toml::Table> {
    doc.get("mcpServers")
        .and_then(toml::Value::as_table)
        .ok_or_else(|| fault("read_config", "mcpServers must be a TOML table", vec![]))
}
fn entries_mut(doc: &mut toml::Table) -> R<&mut toml::Table> {
    doc.get_mut("mcpServers")
        .and_then(toml::Value::as_table_mut)
        .ok_or_else(|| fault("read_config", "mcpServers must be a TOML table", vec![]))
}

impl McpManager {
    /// Starts the actual caller-owned peer after reading the local config.
    /// The factory must not return until it has received the Native ready event.
    pub async fn open<F, Fut>(
        path: PathBuf,
        catalog: McpCatalogObserver,
        error: McpError,
        start: F,
    ) -> R<Arc<Self>>
    where
        F: FnOnce(McpEvent, McpError) -> Fut,
        Fut: Future<Output = R<Arc<dyn McpPeer>>>,
    {
        let document = mcp_config::read(&path)?;
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                document,
                connected: HashSet::new(),
                generations: HashMap::new(),
                revision: 0,
                restored: false,
                closing: false,
                closed: false,
                uncertain: false,
            }),
            catalog,
            error: error.clone(),
        });
        let weak = Arc::downgrade(&shared);
        let events: McpEvent = Arc::new(move |value| {
            if let Some(s) = weak.upgrade() {
                if let Err(e) = s.event(value) {
                    (s.error)(e);
                }
            }
        });
        let peer = start(events, error).await?;
        let result = {
            let mut s = shared.lock()?;
            shared.publish(&mut s)
        };
        if let Err(mut e) = result {
            shared.lock()?.closing = true;
            if let Err(cleanup) = peer.close().await {
                let mut outer = fault("open", "MCP observer and peer cleanup failed", vec![]);
                outer.causes = vec![e, cleanup];
                e = outer;
            }
            return Err(e);
        }
        Ok(Arc::new(Self {
            path,
            shared,
            serial: AsyncMutex::new(()),
            peer,
        }))
    }
    async fn admit(&self) -> R<tokio::sync::MutexGuard<'_, ()>> {
        let guard = self.serial.lock().await;
        let state = self.shared.lock()?;
        if state.closing {
            return Err(fault("request", "MCP manager is closing", vec![]));
        }
        if state.uncertain {
            return Err(fault(
                "request",
                "MCP connection mutation has uncertain completion; close the manager",
                vec![],
            ));
        }
        drop(state);
        Ok(guard)
    }
    pub async fn list(&self) -> R<Value> {
        let _guard = self.admit().await?;
        let doc = mcp_config::read(&self.path)?;
        let mut s = self.shared.lock()?;
        s.document = doc;
        Shared::next(&mut s)
    }
    pub async fn create(&self, input: &Value) -> R<Value> {
        let _guard = self.admit().await?;
        mcp_config::validate_create(input)?;
        let mut doc = mcp_config::read(&self.path)?;
        let name = input.get("name").and_then(Value::as_str).map(|s| s.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')));
        if entries(&doc)?
            .values()
            .any(|e| e.get("name").and_then(toml::Value::as_str) == name)
        {
            return Err(fault("create", "MCP name already exists", vec![]));
        }
        let entry = mcp_config::create_entry(input)?;
        entries_mut(&mut doc)?.insert(Uuid::new_v4().to_string(), entry);
        // Keep the last read document visible to asynchronous native events.
        let mut s = self.shared.lock()?;
        s.document = doc;
        mcp_config::write(&self.path, &s.document)?;
        self.shared.publish(&mut s)
    }
    async fn connection(&self, id: &str, selected: bool) -> R<Value> {
        mcp_config::validate_connect(id, selected)?;
        let doc = mcp_config::read(&self.path)?;
        let entry = entries(&doc)?.get(id).cloned().ok_or_else(|| {
            fault(
                "connect",
                "MCP is not configured",
                vec![json!({"server_id":id})],
            )
        })?;
        let was_connected = {
            let mut s = self.shared.lock()?;
            s.document = doc;
            s.connected.contains(id)
        };
        let fields = if selected {
            json!({"server_id":id,"entry":mcp_config::to_source_json(&entry)})
        } else {
            json!({"server_id":id})
        };
        let mut mutation = MutationGuard {
            shared: &self.shared,
            complete: false,
        };
        let result = self
            .peer
            .request(if selected { "connect" } else { "disconnect" }, fields)
            .await;
        // A returned peer failure is not a successful mutation. Native
        // transport failures independently fence peer readiness.
        let result = match result {
            Ok(value) => value,
            Err(error) => {
                mutation.complete = true;
                return Err(error);
            }
        };
        if result.get("connected").and_then(Value::as_bool) != Some(selected) {
            return Err(fault(
                "connect",
                "MCP service did not confirm connection state",
                vec![result],
            ));
        }
        let write = {
            let mut s = self.shared.lock()?;
            if selected {
                s.connected.insert(id.to_owned());
            } else {
                s.connected.remove(id);
            }
            let e = entries_mut(&mut s.document)?
                .get_mut(id)
                .and_then(toml::Value::as_table_mut)
                .ok_or_else(|| {
                    fault(
                        "connect",
                        "MCP is not configured",
                        vec![json!({"server_id":id})],
                    )
                })?;
            e.insert("connected".into(), toml::Value::Boolean(selected));
            mcp_config::write(&self.path, &s.document)
        };
        if let Err(cause) = write {
            if selected && !was_connected {
                let rollback = self
                    .peer
                    .request("disconnect", json!({"server_id":id}))
                    .await;
                let rollback = rollback.and_then(|value| {
                    if value.get("connected").and_then(Value::as_bool) == Some(false) {
                        Ok(())
                    } else {
                        Err(fault(
                            "rollback",
                            "MCP service did not confirm connection state",
                            vec![value],
                        ))
                    }
                });
                if let Err(cleanup) = rollback {
                    let mut e = fault("connect", "MCP config commit and rollback failed", vec![]);
                    e.causes = vec![cause, cleanup];
                    return Err(e);
                }
                self.shared.lock()?.connected.remove(id);
            }
            let mut s = self.shared.lock()?;
            self.shared.publish(&mut s)?;
            mutation.complete = true;
            return Err(cause);
        }
        let mut s = self.shared.lock()?;
        let snapshot = self.shared.publish(&mut s);
        mutation.complete = true;
        snapshot
    }
    pub async fn connect(&self, id: &str, selected: bool) -> R<Value> {
        let _guard = self.admit().await?;
        self.connection(id, selected).await
    }
    pub async fn restore(&self) -> R<()> {
        let _guard = self.admit().await?;
        let ids = {
            let mut s = self.shared.lock()?;
            if s.restored {
                return Ok(());
            }
            s.restored = true;
            entries(&s.document)?
                .iter()
                .filter(|(_, e)| e.get("connected").and_then(toml::Value::as_bool) == Some(true))
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>()
        };
        for id in ids {
            if let Err(e) = self.connection(&id, true).await {
                (self.shared.error)(e);
            }
        }
        Ok(())
    }
    pub async fn close(&self) -> R<()> {
        self.shared.lock()?.closing = true;
        let _guard = self.serial.lock().await;
        if self.shared.lock()?.closed {
            return Ok(());
        }
        self.peer.close().await?;
        self.shared.lock()?.closed = true;
        Ok(())
    }
    pub fn check_ready(&self) -> R<()> {
        let state = self.shared.lock()?;
        if state.closing {
            return Err(fault("request", "MCP manager is closing", vec![]));
        }
        if state.uncertain {
            return Err(fault(
                "request",
                "MCP connection mutation has uncertain completion; close the manager",
                vec![],
            ));
        }
        drop(state);
        self.peer.check_ready()
    }
    pub fn route(&self) -> super::tool_dispatch_policy::LocalToolRoute {
        self.peer.route()
    }
}
