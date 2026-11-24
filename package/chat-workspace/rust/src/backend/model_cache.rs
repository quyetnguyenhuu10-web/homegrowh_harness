//! Session list-models cache adapter. M1 retains the sole immutable snapshot;
//! this adapter reads it only for a matching command and path.
use crate::dependencies::json_wire::{WireText, WireValue};
use std::{future::Future, sync::Arc};

pub struct CachedModelHandle<Upstream, StaticModels> {
    upstream: Upstream,
    static_models: StaticModels,
    runtime_path: WireText,
}

impl<Upstream, StaticModels> CachedModelHandle<Upstream, StaticModels> {
    pub fn new(upstream: Upstream, static_models: StaticModels, runtime_path: WireText) -> Self {
        Self {
            upstream,
            static_models,
            runtime_path,
        }
    }

    /// Cache-hit data is detached, including every nested field. For any other
    /// key the exact input is moved to the upstream and its Result returned as-is.
    /// The caller owns the runtime and cancellation; no retry or task is spawned.
    pub async fn invoke<Failure, Pending>(
        &self,
        name: String,
        input: WireValue,
    ) -> Result<WireValue, Failure>
    where
        Upstream: Fn(String, WireValue) -> Pending,
        Pending: Future<Output = Result<WireValue, Failure>>,
        StaticModels: Fn() -> Arc<[WireValue]>,
    {
        if name == "list_models"
            && input
                .get("runtime_config_path")
                .and_then(WireValue::as_text)
                == Some(&self.runtime_path)
        {
            let snapshot = (self.static_models)();
            return Ok(WireValue::Array(snapshot.to_vec()));
        }
        (self.upstream)(name, input).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dependencies::error_contract::{HhError, WireHhError};
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    fn wire(text: &str) -> WireValue {
        WireValue::parse_js(text).unwrap()
    }
    fn snapshot(text: &str) -> Arc<[WireValue]> {
        Arc::from(wire(text).as_array().unwrap().to_vec())
    }

    #[tokio::test]
    async fn latest_snapshot_detached_hits_and_exact_forwarding() {
        let state = Arc::new(Mutex::new(snapshot(
            r#"[{"name":"A","reasoning_efforts":["low"],"multimodal":["image"]}]"#,
        )));
        let reads = Arc::new(AtomicUsize::new(0));
        let snapshot_reads = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let error: WireHhError = HhError::new(
            "session_api",
            "upstream",
            "configuration_error",
            "actual failure",
        )
        .into();
        let getter = {
            let state = state.clone();
            let reads = snapshot_reads.clone();
            move || {
                reads.fetch_add(1, Ordering::Relaxed);
                state.lock().unwrap().clone()
            }
        };
        let upstream = {
            let reads = reads.clone();
            let calls = calls.clone();
            let error = error.clone();
            move |name: String, input: WireValue| {
                reads.fetch_add(1, Ordering::Relaxed);
                calls.lock().unwrap().push((name.clone(), input.clone()));
                std::future::ready(if name == "fail" {
                    Err(error.clone())
                } else {
                    Ok(input)
                })
            }
        };
        let handle = CachedModelHandle::new(upstream, getter, "runtime.toml".into());
        let hit = wire(r#"{"runtime_config_path":"runtime.toml"}"#);
        assert_eq!(reads.load(Ordering::Relaxed), 0);
        assert_eq!(snapshot_reads.load(Ordering::Relaxed), 0);
        let mut first = handle
            .invoke("list_models".into(), hit.clone())
            .await
            .unwrap();
        let second = handle
            .invoke("list_models".into(), hit.clone())
            .await
            .unwrap();
        assert_eq!(first, second);
        let WireValue::Array(rows) = &mut first else {
            panic!("expected list")
        };
        let WireValue::Object(model) = &mut rows[0] else {
            panic!("expected model")
        };
        let WireValue::Array(efforts) =
            model.get_mut(&WireText::from("reasoning_efforts")).unwrap()
        else {
            panic!("expected efforts")
        };
        efforts.push(WireValue::String("high".into()));
        assert_eq!(
            second,
            handle
                .invoke("list_models".into(), hit.clone())
                .await
                .unwrap()
        );
        *state.lock().unwrap() = snapshot(r#"[{"name":"B"},{"name":"C"}]"#);
        assert_eq!(
            handle
                .invoke("list_models".into(), hit.clone())
                .await
                .unwrap(),
            wire(r#"[{"name":"B"},{"name":"C"}]"#)
        );
        assert_eq!(reads.load(Ordering::Relaxed), 0);
        assert_eq!(snapshot_reads.load(Ordering::Relaxed), 4);

        for (name, input) in [
            (
                "list_models",
                wire(r#"{"runtime_config_path":"Runtime.toml","extra":[1]}"#),
            ),
            ("list_models", wire("{}")),
            ("list_models", wire(r#"{"runtime_config_path":null}"#)),
            ("LIST_MODELS", hit.clone()),
        ] {
            assert_eq!(
                handle.invoke(name.into(), input.clone()).await.unwrap(),
                input.clone()
            );
            assert_eq!(
                calls.lock().unwrap().last(),
                Some(&(name.to_owned(), input))
            );
        }
        assert_eq!(handle.invoke("fail".into(), hit).await.unwrap_err(), error);
        assert_eq!(reads.load(Ordering::Relaxed), 5);
        assert_eq!(snapshot_reads.load(Ordering::Relaxed), 4);
    }
}
