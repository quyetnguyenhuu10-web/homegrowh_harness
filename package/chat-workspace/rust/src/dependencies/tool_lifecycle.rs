//! Pure tool lifecycle transition. A terminal result is not delivery proof.
use crate::dependencies::json_wire::WireText;
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCommand {
    pub conversation_id: WireText,
    pub terminal_id: WireText,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleIdentity {
    pub conversation_id: WireText,
    pub turn_id: WireText,
    pub call_id: WireText,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleKind {
    Ordinary,
    TerminalCommand,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LifecyclePhase {
    Pending,
    Running,
    Completed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LifecycleRow {
    #[serde(flatten)]
    pub identity: LifecycleIdentity,
    pub kind: LifecycleKind,
    pub phase: LifecyclePhase,
    pub native: Option<NativeCommand>,
    pub delivered: Vec<NativeCommand>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LifecycleEvent {
    Snapshot {
        #[serde(flatten)]
        identity: LifecycleIdentity,
        ready: bool,
        valid: bool,
    },
    Result {
        #[serde(flatten)]
        identity: LifecycleIdentity,
        native: Option<NativeCommand>,
    },
    CreationFailed {
        #[serde(flatten)]
        identity: LifecycleIdentity,
    },
    Delivered {
        native: NativeCommand,
    },
    Output {
        native: NativeCommand,
    },
}

fn finish_if_delivered(row: &mut LifecycleRow) {
    if row.kind == LifecycleKind::TerminalCommand
        && row.native.as_ref().is_some_and(|native| {
            native.conversation_id == row.identity.conversation_id && row.delivered.contains(native)
        })
    {
        row.phase = LifecyclePhase::Completed;
    }
}

/// Consume the caller's owned state and apply exactly one observed event.
/// No clocks, receipt synthesis, scheduling, or hidden lifecycle owner.
pub fn step_lifecycle(mut row: LifecycleRow, event: LifecycleEvent) -> LifecycleRow {
    if row.phase == LifecyclePhase::Completed {
        return row;
    }
    match event {
        LifecycleEvent::Output { .. } => {}
        LifecycleEvent::Delivered { native } => {
            row.delivered.insert(0, native);
            finish_if_delivered(&mut row);
        }
        LifecycleEvent::Snapshot {
            identity,
            ready: true,
            valid: true,
        } if identity == row.identity => {
            row.phase = LifecyclePhase::Running;
        }
        LifecycleEvent::CreationFailed { identity } if identity == row.identity => {
            row.phase = LifecyclePhase::Completed;
        }
        LifecycleEvent::Result { identity, native } if identity == row.identity => {
            if row.kind == LifecycleKind::Ordinary {
                row.phase = LifecyclePhase::Completed;
            } else {
                row.native = native;
                finish_if_delivered(&mut row);
            }
        }
        _ => {}
    }
    row
}
