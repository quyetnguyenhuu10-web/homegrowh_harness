//! Resident Native process ownership. One pool is bound to one trusted
//! runtime policy path, and one exclusive Session lease per conversation.
//! Dropped/uncertain leases stay fenced; transport EOF is not closure proof.
use crate::{
    native_bridge::HubTransportLayout,
    native_runtime::{NativeCancelHandle, NativeRuntime},
    ConversationId, HHError, SendId,
};
use std::{
    collections::HashMap,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

fn fault(message: &str) -> HHError {
    HHError::root("resident_runtime", "state_error", message)
}
enum Slot {
    Idle(Box<NativeRuntime>),
    Busy { token: Uuid, send: SendId },
    Fenced,
}
#[derive(Default)]
struct State {
    closing: bool,
    slots: HashMap<ConversationId, Slot>,
}
struct Inner {
    state: Mutex<State>,
    executable: PathBuf,
    policy: PathBuf,
    capacity: usize,
}
#[derive(Clone)]
pub struct ResidentPool {
    inner: Arc<Inner>,
}
pub struct ResidentLease {
    inner: Arc<Inner>,
    owner: ConversationId,
    send: SendId,
    token: Uuid,
    runtime: Option<Box<NativeRuntime>>,
    cancel: NativeCancelHandle,
    reused: bool,
}
impl ResidentPool {
    pub fn new(executable: &Path, policy: &Path, capacity: usize) -> Result<Self, HHError> {
        if !executable.is_absolute()
            || !executable.is_file()
            || !policy.is_absolute()
            || !policy.is_file()
            || capacity == 0
            || capacity > 1024
        {
            return Err(fault("Invalid trusted resident runtime configuration"));
        }
        Ok(Self {
            inner: Arc::new(Inner {
                state: Mutex::new(State::default()),
                executable: executable.into(),
                policy: policy.into(),
                capacity,
            }),
        })
    }
    pub async fn acquire(
        &self,
        owner: ConversationId,
        send: SendId,
    ) -> Result<ResidentLease, HHError> {
        let token = Uuid::new_v4();
        let previous = {
            let mut s = self
                .inner
                .state
                .lock()
                .map_err(|_| fault("Resident pool poisoned"))?;
            if s.closing {
                return Err(fault("Resident pool is fenced"));
            }
            if matches!(s.slots.get(&owner), Some(Slot::Busy { .. } | Slot::Fenced)) {
                return Err(fault("Conversation already leased or closure unconfirmed"));
            }
            if !s.slots.contains_key(&owner) && s.slots.len() >= self.inner.capacity {
                return Err(fault("Resident capacity exceeded"));
            }
            s.slots.insert(
                owner.clone(),
                Slot::Busy {
                    token,
                    send: send.clone(),
                },
            )
        };
        // Reservation survives an abandoned startup: Drop fences rather
        // than admitting a second process on an uncertain old identity.
        let mut reservation = Reservation {
            inner: self.inner.clone(),
            owner: owner.clone(),
            token,
            armed: true,
        };
        let previous = match previous {
            Some(Slot::Idle(r)) if r.confirmed_exit_error()?.is_some() => None,
            other => other,
        };
        let reused = matches!(previous, Some(Slot::Idle(_)));
        let mut runtime = match previous {
            Some(Slot::Idle(mut r)) => {
                if !r.reusable()? {
                    return Err(fault("Resident failed reuse health check"));
                }
                r
            }
            None => match NativeRuntime::open(
                    &self.inner.executable,
                    HubTransportLayout::Multicall,
                    &[OsString::from("--"), OsString::from("session_runtime_v2")],
                )
                .await {
                    Ok(runtime) => Box::new(runtime),
                    Err(e) if e.source == "native_session_runtime" && e.operation == "runtime_process" && e.r#type == "process_error" => {
                        reservation.retire()?;
                        return Err(e);
                    }
                    Err(e) => return Err(e),
                },
            _ => unreachable!("reservation under pool lock"),
        };
        runtime.bind_resident(&owner, &self.inner.policy);
        let cancel = runtime.new_control_lease();
        if self
            .inner
            .state
            .lock()
            .map_err(|_| fault("Resident pool poisoned"))?
            .closing
        {
            runtime.shutdown_resident(Duration::from_secs(10)).await?;
            return Err(fault("Resident pool fenced during acquisition"));
        }
        reservation.armed = false;
        Ok(ResidentLease {
            inner: self.inner.clone(),
            owner,
            send,
            token,
            runtime: Some(runtime),
            cancel,
            reused,
        })
    }
    pub fn fence(&self) -> Result<(), HHError> {
        self.inner
            .state
            .lock()
            .map_err(|_| fault("Resident pool poisoned"))?
            .closing = true;
        Ok(())
    }
    /// Deletion/shutdown must close the actual resident before removing its
    /// owner. An active or uncertain lease cannot be retired by this path.
    pub async fn close_idle(&self, owner: &ConversationId) -> Result<(), HHError> {
        let runtime = {
            let mut s = self
                .inner
                .state
                .lock()
                .map_err(|_| fault("Resident pool poisoned"))?;
            match s.slots.get(owner) {
                None => return Ok(()),
                Some(Slot::Idle(_)) => {}
                _ => return Err(fault("Resident lease not idle")),
            }
            match s.slots.insert(owner.clone(), Slot::Fenced) {
                Some(Slot::Idle(r)) => r,
                _ => unreachable!(),
            }
        };
        let mut runtime = runtime;
        // Reserve the owner through transport shutdown.
        if runtime.confirmed_exit_error()?.is_none() {
            runtime.shutdown_resident(Duration::from_secs(10)).await?;
        }
        self.inner
            .state
            .lock()
            .map_err(|_| fault("Resident pool poisoned"))?
            .slots
            .remove(owner);
        Ok(())
    }
    pub async fn drain(&self) -> Result<(), HHError> {
        self.fence()?;
        let owners: Vec<_> = self
            .inner
            .state
            .lock()
            .map_err(|_| fault("Resident pool poisoned"))?
            .slots
            .keys()
            .cloned()
            .collect();
        let mut failure = None;
        for owner in owners {
            if let Err(e) = self.close_idle(&owner).await {
                failure = Some(e);
            }
        }
        failure.map_or(Ok(()), Err)
    }
}

struct Reservation {
    inner: Arc<Inner>,
    owner: ConversationId,
    token: Uuid,
    armed: bool,
}
impl Reservation {
    fn retire(&mut self) -> Result<(), HHError> {
        let mut state = self.inner.state.lock().map_err(|_| fault("Resident pool poisoned"))?;
        if !matches!(state.slots.get(&self.owner), Some(Slot::Busy {token,..}) if *token == self.token) {
            return Err(fault("Resident reservation identity changed"));
        }
        state.slots.remove(&self.owner);
        self.armed = false;
        Ok(())
    }
}
fn fence_token(inner: &Inner, owner: &ConversationId, token: Uuid) {
    if let Ok(mut state) = inner.state.lock() {
        if matches!(state.slots.get(owner),Some(Slot::Busy{token:t,..}) if *t == token) {
            state.slots.insert(owner.clone(), Slot::Fenced);
        }
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        if self.armed {
            fence_token(&self.inner, &self.owner, self.token);
        }
    }
}
impl ResidentLease {
    pub fn owner(&self) -> &ConversationId {
        &self.owner
    }
    pub fn send(&self) -> &SendId {
        &self.send
    }
    pub fn reused(&self) -> bool {
        self.reused
    }
    pub fn cancel_handle(&self) -> NativeCancelHandle {
        self.cancel.clone()
    }
    pub fn runtime(&mut self) -> &mut NativeRuntime {
        self.runtime.as_deref_mut().expect("owned lease")
    }
    /// Release is only an actual observed closed Session, not a Send seal.
    /// The caller retains the separate dispatcher and Chat executor lease.
    pub fn release(mut self) -> Result<(), HHError> {
        let runtime = self.runtime.as_mut().expect("owned lease");
        if !runtime.reusable()? {
            return Err(fault("Cannot release an open or uncertain Native Session"));
        }
        runtime.end_control_lease();
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| fault("Resident pool poisoned"))?;
        if !matches!(state.slots.get(&self.owner),Some(Slot::Busy{token,send}) if *token == self.token && send == &self.send)
        {
            return Err(fault("Resident lease identity changed"));
        }
        state
            .slots
            .insert(self.owner.clone(), Slot::Idle(self.runtime.take().unwrap()));
        Ok(())
    }
    /// Retire an OS-confirmed dead process after the sole EventPort reader
    /// has drained accepted events. This does not return a reusable Session.
    pub(crate) fn retire_exited(mut self) -> Result<(), HHError> {
        let runtime = self.runtime.as_mut().expect("owned lease");
        if runtime.confirmed_exit_error()?.is_none() {
            return Err(fault("Cannot retire resident without OS exit evidence"));
        }
        let mut state = self.inner.state.lock().map_err(|_| fault("Resident pool poisoned"))?;
        if !matches!(state.slots.get(&self.owner),Some(Slot::Busy{token,send}) if *token == self.token && send == &self.send) {
            return Err(fault("Resident lease identity changed"));
        }
        drop(self.runtime.take());
        state.slots.remove(&self.owner);
        Ok(())
    }
}
impl Drop for ResidentLease {
    fn drop(&mut self) {
        if self.runtime.is_some() {
            fence_token(&self.inner, &self.owner, self.token);
        }
    }
}
