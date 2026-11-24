//! Supervisor capability for a trusted local Host. Renderer requests cannot
//! register or invoke this endpoint; the token is consumed before spawning.
use super::root_endpoint_client::RootEndpointClient;
use crate::dependencies::{error_contract::{HhError, WireHhError}, json_wire::WireValue as W};
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;
type R<T> = Result<T, WireHhError>;
fn fault(message: &str) -> WireHhError {
    HhError::new("chat_workspace", "extension_host", "state_error", message).into()
}
pub struct ExtensionHost {
    token: Option<String>,
    endpoint: Mutex<Option<Arc<RootEndpointClient>>>,
}
impl ExtensionHost {
    pub fn new(token: Option<String>, url: Option<String>) -> R<Arc<Self>> {
        if token.as_ref().is_some_and(|t| t.len()!=64 || !t.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) {
            return Err(fault("Invalid extension Host capability"));
        }
        let owner = Arc::new(Self { token, endpoint: Mutex::new(None) });
        if let Some(url) = url { owner.set_url(Some(&url))?; }
        Ok(owner)
    }
    pub fn authorize(&self, header: Option<&str>) -> bool {
        self.token.as_ref().is_some_and(|t| {
            let expected = format!("Bearer {t}");
            header.is_some_and(|h| h.len()==expected.len() && h.bytes().zip(expected.bytes()).fold(0u8, |diff,(a,b)|diff|(a^b))==0)
        })
    }
    pub fn set_url(&self, value: Option<&str>) -> R<()> {
        let token = self.token.as_deref().ok_or_else(|| fault("Extension Host capability is not configured"))?;
        let client = value.map(|value| {
            let url = url::Url::parse(value).map_err(|_|fault("Invalid extension Host URL"))?;
            if url.scheme()!="http" || !matches!(url.host_str(),Some("127.0.0.1"|"[::1]"))
                || url.port().is_none() || url.path()!="/extension-control"
                || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
                return Err(fault("Extension Host requires an explicit local /extension-control URL"));
            }
            RootEndpointClient::new(&url.origin().ascii_serialization(),Some(token)).map(Arc::new)
        }).transpose()?;
        *self.endpoint.lock().unwrap() = client;
        Ok(())
    }
    pub async fn call(&self, command: W, cancel: &CancellationToken) -> R<W> {
        let client = self.endpoint.lock().unwrap().clone().ok_or_else(|| fault("Extension Host is not registered"))?;
        client.extension_host_control(command,cancel).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registration_rejects_missing_capability_and_nonlocal_or_wrong_route() {
        let token="a".repeat(64);
        let owner=ExtensionHost::new(Some(token.clone()),None).unwrap();
        assert!(!owner.authorize(None));
        assert!(!owner.authorize(Some("Bearer wrong")));
        assert!(owner.authorize(Some(&format!("Bearer {token}"))));
        for bad in ["http://example.com:123/extension-control","http://127.0.0.1:123/other","http://127.0.0.1:123/extension-control?x=1"] {
            assert!(owner.set_url(Some(bad)).is_err());
        }
        owner.set_url(Some("http://127.0.0.1:123/extension-control")).unwrap();
        owner.set_url(None).unwrap();
        assert!(ExtensionHost::new(None,Some("http://127.0.0.1:123/extension-control".into())).is_err());
    }
}
