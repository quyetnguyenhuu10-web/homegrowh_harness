//! Only the existing Workspace public HTTP surface is consumed here.
use crate::error::{HhError, HostResult, fault, unwrap_envelope};
use serde_json::{Value, json};
use std::time::Duration;
use url::Url;

#[derive(Clone)]
pub struct Workspace {
    endpoint: Url,
    client: reqwest::Client,
}

impl Workspace {
    pub fn new(input: &str) -> HostResult<Self> {
        let endpoint = Url::parse(input)
            .map_err(|_| fault("workspace_config", "Invalid Chat endpoint", vec![]))?;
        if endpoint.scheme() != "http"
            || endpoint.host_str() != Some("127.0.0.1")
            || endpoint.port().is_none()
            || endpoint.path() != "/v1/models"
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
        {
            return Err(fault(
                "workspace_config",
                "Chat control must use http://127.0.0.1:<port>/v1/models",
                vec![],
            ));
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| network("workspace_config", e))?;
        Ok(Self { endpoint, client })
    }
    pub fn renderer_url(&self) -> String {
        self.endpoint
            .join("/chat/index.html")
            .expect("fixed relative URL")
            .to_string()
    }
    pub fn renderer_origin(&self) -> String {
        self.endpoint.origin().ascii_serialization()
    }
    pub async fn request(&self, request: Value) -> HostResult<Value> {
        let method = request
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                fault(
                    "chat_request",
                    "Invalid or forbidden Chat Workspace request",
                    vec![],
                )
            })?;
        if method == "shutdown" {
            return Err(fault(
                "chat_request",
                "Invalid or forbidden Chat Workspace request",
                vec![],
            ));
        }
        let endpoint = if method.starts_with("models_") {
            self.endpoint.clone()
        } else {
            self.endpoint
                .join("/v1/chat/requests")
                .expect("fixed relative URL")
        };
        self.post(
            endpoint,
            json!({"request":request}),
            None,
            Duration::from_secs(15),
            "workspace",
        )
        .await
    }
    pub async fn register_host(&self, url: Option<&str>, grant: &str) -> HostResult<()> {
        let result = self
            .post(
                self.endpoint
                    .join("/v1/extension/host")
                    .expect("fixed relative URL"),
                json!({"url":url}),
                Some(grant),
                Duration::from_secs(10),
                "extension_host",
            )
            .await?;
        if result != Value::Bool(true) {
            return Err(fault(
                "extension_host",
                "Chat rejected Host registration",
                vec![],
            ));
        }
        Ok(())
    }
    async fn post(
        &self,
        endpoint: Url,
        body: Value,
        grant: Option<&str>,
        timeout: Duration,
        operation: &str,
    ) -> HostResult<Value> {
        let mut request = self.client.post(endpoint).timeout(timeout).json(&body);
        if let Some(grant) = grant {
            request = request.bearer_auth(grant);
        }
        let response = request.send().await.map_err(|e| network(operation, e))?;
        let status = response.status();
        let packet = response
            .json::<Value>()
            .await
            .map_err(|e| network(operation, e))?;
        if !status.is_success() && packet.get("error") == Some(&Value::Null) {
            return Err(fault(
                operation,
                "Chat rejected the request",
                vec![json!({"status":status.as_u16()})],
            ));
        }
        unwrap_envelope(packet, operation)
    }
}
fn network(operation: &str, error: reqwest::Error) -> HhError {
    // The request body/Authorization are never placed in an error/log record.
    HhError {
        source: "desktop".into(),
        operation: operation.into(),
        kind: "system_error".into(),
        message: error.without_url().to_string(),
        data: vec![],
        causes: vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_configured_loopback_model_endpoint() {
        let w = Workspace::new("http://127.0.0.1:9011/v1/models").unwrap();
        assert_eq!(w.renderer_url(), "http://127.0.0.1:9011/chat/index.html");
        for invalid in [
            "http://localhost:9011/v1/models",
            "http://127.0.0.1/v1/models",
            "https://127.0.0.1:9011/v1/models",
            "http://127.0.0.1:9011/v1/models?x=1",
            "http://user@127.0.0.1:9011/v1/models",
            "http://127.0.0.1:9011/v1/chat/requests",
        ] {
            assert!(Workspace::new(invalid).is_err(), "{invalid}");
        }
    }
}
