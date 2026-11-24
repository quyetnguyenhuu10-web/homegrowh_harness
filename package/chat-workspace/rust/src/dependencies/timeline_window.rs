//! Payload-free Chat viewport. Snapshot storage and render delivery belong to Views.
use crate::dependencies::{
    error_contract::HhError,
    json_wire::{WireText, WireValue},
};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Older,
    Newer,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Mutation<'a> {
    Clear,
    Append { items: Vec<&'a WireValue> },
    Prepend { items: Vec<&'a WireValue> },
    TrimStart { count: usize },
    TrimEnd { count: usize },
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum WindowChange<'a> {
    Batch {
        mutations: Vec<Mutation<'a>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        direction: Option<Direction>,
        #[serde(skip_serializing_if = "Option::is_none")]
        response: Option<PageResponse>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageResponse {
    pub request_id: u64,
    pub has_more: bool,
    pub has_older: bool,
    pub has_newer: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct WindowRange {
    pub first: isize,
    pub last: isize,
    pub older: bool,
    pub newer: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult<'a> {
    pub at_tail: bool,
    pub rows: &'a [WireValue],
}

pub struct TimelineWindow {
    page_size: usize,
    max_rows: usize,
    visible: Vec<WireText>,
    has_older: bool,
    has_newer: bool,
}

fn safe_integer(n: f64) -> Option<u64> {
    (n.is_finite() && (0.0..=9_007_199_254_740_991.0).contains(&n) && n.fract() == 0.0)
        .then_some(n as u64)
}

// The row contract is an optional string identity. Admission of arbitrary
// malformed payloads belongs to the caller; absent and empty IDs are distinct.
fn id(row: &WireValue) -> Option<&WireText> {
    row.get("id").and_then(WireValue::as_text)
}
fn key(row: &WireValue) -> Option<&WireText> {
    id(row).filter(|id| id.as_str() != Some(""))
}

impl TimelineWindow {
    pub fn new(page_size: f64, max_rows: f64, has_older: Option<bool>) -> Result<Self, HhError> {
        let sizes = safe_integer(page_size)
            .zip(safe_integer(max_rows))
            .filter(|(page, max)| *page > 0 && max >= page)
            .and_then(|(page, max)| {
                Some((usize::try_from(page).ok()?, usize::try_from(max).ok()?))
            });
        let Some((page_size, max_rows)) = sizes else {
            return Err(HhError::new(
                "conversation_timeline",
                "window",
                "validation_error",
                "Window sizes must be positive safe integers with maxRows >= pageSize",
            ));
        };
        Ok(Self {
            page_size,
            max_rows,
            visible: Vec::new(),
            has_older: has_older.unwrap_or(true),
            has_newer: false,
        })
    }

    pub fn at_tail(&self) -> bool {
        !self.has_newer
    }
    pub fn ids(&self) -> Vec<WireText> {
        self.visible.clone()
    }
    pub fn has_older(&self) -> bool {
        self.has_older
    }
    pub fn set_has_older(&mut self, value: bool) {
        self.has_older = value;
    }
    /// Range-backed owner supplies authoritative edges and the retained IDs.
    /// No local row-index inference is used for remote history.
    pub fn replace_range(&mut self, rows: &[WireValue], older: bool, newer: bool) {
        self.visible = rows.iter().filter_map(key).cloned().collect();
        self.has_older = older;
        self.has_newer = newer;
    }

    pub fn range(&self, rows: &[WireValue]) -> WindowRange {
        let first = rows.iter().position(|row| id(row) == self.visible.first());
        let last = rows.iter().position(|row| id(row) == self.visible.last());
        WindowRange {
            first: first.map_or(-1, |i| i as isize),
            last: last.map_or(-1, |i| i as isize),
            older: first.is_some_and(|i| i > 0) || self.has_older,
            newer: last.is_some_and(|i| i < rows.len().saturating_sub(1)),
        }
    }

    pub fn live(&mut self, row: &WireValue) {
        let Some(id) = key(row) else { return };
        if self.has_newer || self.visible.contains(id) {
            return;
        }
        if self.visible.len() >= self.max_rows {
            self.has_older = true;
            self.visible.remove(0);
        }
        self.visible.push(id.clone());
    }

    pub fn open<'a>(&mut self, rows: &'a [WireValue]) -> WindowChange<'a> {
        let items = &rows[rows.len().saturating_sub(self.page_size)..];
        self.visible = items.iter().filter_map(key).cloned().collect();
        self.has_newer = false;
        WindowChange::Batch {
            mutations: vec![
                Mutation::Clear,
                Mutation::Append {
                    items: items.iter().collect(),
                },
            ],
            direction: None,
            response: None,
        }
    }

    pub fn sync<'a>(&mut self, rows: &'a [WireValue]) -> SyncResult<'a> {
        if self.has_newer {
            return SyncResult {
                at_tail: false,
                rows: &[],
            };
        }
        let items = &rows[rows.len().saturating_sub(self.max_rows)..];
        let updated: Vec<_> = items.iter().filter_map(key).cloned().collect();
        if let (Some(previous), Some(next)) = (self.visible.first(), updated.first()) {
            if previous != next {
                self.has_older = true;
            }
        }
        self.visible = updated;
        SyncResult {
            at_tail: true,
            rows: items,
        }
    }

    pub fn page<'a>(
        &mut self,
        rows: &'a [WireValue],
        direction: &str,
        request_id: f64,
        keep_live_tail: bool,
    ) -> Result<WindowChange<'a>, HhError> {
        let direction = match direction {
            "older" => Some(Direction::Older),
            "newer" => Some(Direction::Newer),
            _ => None,
        };
        let Some((direction, request_id)) = direction.zip(safe_integer(request_id)) else {
            return Err(HhError::new(
                "conversation_timeline",
                "page",
                "validation_error",
                "Invalid page direction or request identity",
            ));
        };
        let older = direction == Direction::Older;
        let was_at_tail = self.at_tail();
        let range = self.range(rows);
        let (start, end) = if older {
            let end = range.first.max(0) as usize;
            (end.saturating_sub(self.page_size), end)
        } else {
            let start = (range.last + 1) as usize;
            (start, start.saturating_add(self.page_size).min(rows.len()))
        };
        let existing: HashSet<_> = self.visible.iter().collect();
        let novel: Vec<_> = rows[start..end]
            .iter()
            .filter(|row| key(row).is_none_or(|id| !existing.contains(id)))
            .collect();
        let added: Vec<_> = novel.iter().filter_map(|row| key(row)).cloned().collect();
        let mut combined = if older {
            let mut combined = added;
            combined.append(&mut self.visible);
            combined
        } else {
            let mut combined = std::mem::take(&mut self.visible);
            combined.extend(added);
            combined
        };
        let trim = combined.len().saturating_sub(self.max_rows);
        if older {
            combined.truncate(self.max_rows);
        } else if trim > 0 {
            combined.drain(..trim);
            self.has_older = true;
        }
        self.visible = combined;
        let edges = self.range(rows);
        self.has_newer = !(keep_live_tail && older && was_at_tail && trim == 0) && edges.newer;
        let mut mutations = vec![if older {
            Mutation::Prepend { items: novel }
        } else {
            Mutation::Append { items: novel }
        }];
        if trim > 0 {
            mutations.push(if older {
                Mutation::TrimEnd { count: trim }
            } else {
                Mutation::TrimStart { count: trim }
            });
        }
        Ok(WindowChange::Batch {
            mutations,
            direction: Some(direction),
            response: Some(PageResponse {
                request_id,
                has_more: if older { edges.older } else { edges.newer },
                has_older: edges.older,
                has_newer: self.has_newer,
            }),
        })
    }
}
