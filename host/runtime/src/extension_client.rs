//! HTTP consumer of the independent Rust extension service.
use crate::error::{HhError, HostResult, fault};
use serde_json::{Value, json};
use std::time::Duration;
use url::Url;

pub struct ExtensionClient {
    origin: Url,
    token: String,
    http: reqwest::Client,
}
impl ExtensionClient {
    pub fn new(endpoint: &str, token: String) -> HostResult<Self> {
        let origin=Url::parse(endpoint).map_err(|_| fault("extension_client","Invalid service endpoint",vec![]))?;
        if origin.scheme()!="http" || origin.host_str()!=Some("127.0.0.1") || origin.port().is_none()
            || !origin.username().is_empty() || origin.password().is_some() || origin.query().is_some()
            || origin.fragment().is_some() || origin.path()!="/v1/host/request" {
            return Err(fault("extension_client","Expected local extension service endpoint",vec![]));
        }
        let http=reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(90)).build()
            .map_err(|e| fault("extension_client",e.without_url().to_string(),vec![]))?;
        Ok(Self {origin,token,http})
    }
    pub fn endpoint(&self) -> &str { self.origin.as_str() }
    pub async fn call(&self, path: &str, input: Option<Value>) -> HostResult<Value> {
        let url=self.origin.join(path).expect("fixed manager route");
        let req=match input {Some(body)=>self.http.post(url).json(&body),None=>self.http.get(url)};
        let response=req.bearer_auth(&self.token).send().await.map_err(|e|fault("extension_client",e.without_url().to_string(),vec![]))?;
        let status=response.status();
        let packet=response.json::<Value>().await.map_err(|e|fault("extension_client",e.without_url().to_string(),vec![]))?;
        if !status.is_success() {
            return Err(serde_json::from_value::<HhError>(packet["error"].clone()).unwrap_or_else(|_|fault("extension_client","Extension service refused request",vec![json!({"status":status.as_u16()})])));
        }
        Ok(packet)
    }
}
