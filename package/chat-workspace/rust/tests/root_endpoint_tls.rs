use hh_chat_backend::backend::root_endpoint_client::RootEndpointClient;
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair, KeyUsagePurpose};
use std::{fs, path::PathBuf, process::Command, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::timeout,
};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{ServerConfig, crypto::ring, pki_types::PrivatePkcs8KeyDer},
};
use tokio_util::sync::CancellationToken;

const CASE: &str = "HH_CHAT_K016_TLS_CHILD_CASE";
const ENDPOINT: &str = "HH_CHAT_K016_TLS_CHILD_ENDPOINT";
const TOKEN: &str = "abababababababababababababababababababababababababababababababab";
const BAD_PEM: &str = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";

// rcgen's PEM feature is deliberately disabled in the crate. Encode the
// generated DER test fixture without adding any production/test dependency.
fn pem(der: &[u8]) -> String {
    const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::from("-----BEGIN CERTIFICATE-----\n");
    for (i, chunk) in der.chunks(3).enumerate() {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        out.push(B64[(a >> 2) as usize] as char);
        out.push(B64[(((a & 3) << 4) | (b >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 {
            B64[(((b & 15) << 2) | (c >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[(c & 63) as usize] as char
        } else {
            '='
        });
        if i % 16 == 15 {
            out.push('\n');
        }
    }
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out.push_str("-----END CERTIFICATE-----\n");
    out
}

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// Separate processes give each case a fresh process trust snapshot. No
// mutation of the shared test harness's environment or verifier is needed.
#[test]
fn extra_ca_child() {
    let Ok(case) = std::env::var(CASE) else {
        return;
    };
    let endpoint = std::env::var(ENDPOINT).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        timeout(Duration::from_secs(5), async {
            let client = RootEndpointClient::new(&endpoint, Some(TOKEN)).unwrap();
            if case == "pre-cancel-before-read" {
                let cancelled = CancellationToken::new();
                cancelled.cancel();
                assert_eq!(
                    client
                        .list_conversations(&cancelled)
                        .await
                        .unwrap_err()
                        .message,
                    "Request cancelled"
                );
            }
            if matches!(
                case.as_str(),
                "removed-before-first" | "pre-cancel-before-read"
            ) {
                fs::remove_file(std::env::var_os("NODE_EXTRA_CA_CERTS").unwrap()).unwrap();
            }
            if case == "created-before-first" {
                let path = PathBuf::from(std::env::var_os("NODE_EXTRA_CA_CERTS").unwrap());
                fs::copy(path.parent().unwrap().join("ca.pem"), &path).unwrap();
            }
            let result = client.list_conversations(&CancellationToken::new()).await;
            if matches!(
                case.as_str(),
                "valid" | "mixed" | "snapshot" | "bundle" | "created-before-first"
            ) {
                assert_eq!(result.unwrap(), true);
            } else {
                let error = result.unwrap_err();
                assert_eq!(error.operation, "/v1/conversations");
                assert_ne!(error.kind, "protocol_error");
            }
            if case == "snapshot" {
                // Only this case's private scratch file is removed. Another
                // constructor must retain the process's original trust.
                fs::remove_file(std::env::var_os("NODE_EXTRA_CA_CERTS").unwrap()).unwrap();
                let client = RootEndpointClient::new(&endpoint, Some(TOKEN)).unwrap();
                assert_eq!(
                    client
                        .list_conversations(&CancellationToken::new())
                        .await
                        .unwrap(),
                    true
                );
            }
        })
        .await
        .unwrap();
    });
}

#[tokio::test]
async fn inherited_private_ca_preserves_verified_tls() {
    timeout(Duration::from_secs(40), async {
        let mut ca = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca.distinguished_name
            .push(DnType::CommonName, "HH K016 private test CA");
        ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        let ca_key = KeyPair::generate().unwrap();
        let ca_cert = ca.self_signed(&ca_key).unwrap();
        let leaf_key = KeyPair::generate().unwrap();
        let leaf = CertificateParams::new(vec!["127.0.0.1".to_owned()])
            .unwrap()
            .signed_by(&leaf_key, &Issuer::from_params(&ca, &ca_key))
            .unwrap();
        let unrelated =
            rcgen::generate_simple_self_signed(vec!["unrelated.invalid".into()]).unwrap();
        let server_config = ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![leaf.der().clone()],
                PrivatePkcs8KeyDer::from(leaf_key.serialize_der()).into(),
            )
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let scratch = Scratch(std::env::temp_dir().join(format!(
            "hh-chat-k016-tls-{}-{}",
            std::process::id(),
            port
        )));
        fs::create_dir(&scratch.0).unwrap();
        let ca_pem = pem(ca_cert.der());
        let unrelated_pem = pem(unrelated.cert.der());
        fs::write(scratch.0.join("ca.pem"), &ca_pem).unwrap();
        fs::write(scratch.0.join("snapshot.pem"), &ca_pem).unwrap();
        fs::write(scratch.0.join("removed.pem"), &ca_pem).unwrap();
        fs::write(scratch.0.join("cancelled.pem"), &ca_pem).unwrap();
        fs::write(scratch.0.join("mixed.pem"), format!("{ca_pem}{BAD_PEM}")).unwrap();
        fs::write(
            scratch.0.join("bad-first.pem"),
            format!("{BAD_PEM}{ca_pem}"),
        )
        .unwrap();
        fs::write(scratch.0.join("unrelated.pem"), &unrelated_pem).unwrap();
        fs::write(
            scratch.0.join("bundle.pem"),
            format!("{unrelated_pem}{ca_pem}"),
        )
        .unwrap();
        fs::write(scratch.0.join("bad.pem"), "not a certificate").unwrap();

        let cases = [
            ("valid", Some("ca.pem"), true, false),
            ("unset", None, false, false),
            ("missing", Some("missing.pem"), false, false),
            ("bad", Some("bad.pem"), false, false),
            ("mixed", Some("mixed.pem"), true, false),
            ("bad-first", Some("bad-first.pem"), false, false),
            ("unrelated", Some("unrelated.pem"), false, false),
            ("wrong-host", Some("ca.pem"), false, true),
            ("bundle", Some("bundle.pem"), true, false),
            ("snapshot", Some("snapshot.pem"), true, false),
            ("removed-before-first", Some("removed.pem"), false, false),
            ("created-before-first", Some("created.pem"), true, false),
            (
                "pre-cancel-before-read",
                Some("cancelled.pem"),
                false,
                false,
            ),
        ];
        let server = tokio::spawn(async move {
            let acceptor = TlsAcceptor::from(Arc::new(server_config));
            for (case, _, succeeds, _) in cases {
                for _ in 0..if case == "snapshot" { 2 } else { 1 } {
                    let (socket, _) = listener.accept().await.unwrap();
                    let handshake = acceptor.accept(socket).await;
                    if !succeeds {
                        assert!(handshake.is_err(), "invalid peer admitted: {case}");
                        continue;
                    }
                    let mut stream = handshake.unwrap();
                    let mut request = Vec::new();
                    while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                        let mut chunk = [0; 2048];
                        let count = stream.read(&mut chunk).await.unwrap();
                        assert!(count > 0 && request.len() < 16 * 1024);
                        request.extend_from_slice(&chunk[..count]);
                    }
                    let headers = String::from_utf8(request).unwrap().to_ascii_lowercase();
                    assert!(headers.starts_with("get /v1/conversations http/1.1\r\n"));
                    assert!(headers.contains(&format!("authorization: bearer {TOKEN}\r\n")));
                    let body = br#"{"value":true,"error":null}"#;
                    stream.write_all(format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    ).as_bytes()).await.unwrap();
                    stream.write_all(body).await.unwrap();
                    stream.flush().await.unwrap();
                }
            }
        });
        for (case, bundle, _, wrong_host) in cases {
            let host = if wrong_host { "localhost" } else { "127.0.0.1" };
            let mut child = Command::new(std::env::current_exe().unwrap());
            child.args(["--exact", "extra_ca_child", "--nocapture"]);
            child
                .env(CASE, case)
                .env(ENDPOINT, format!("https://{host}:{port}"));
            child.env_remove("NODE_EXTRA_CA_CERTS");
            if let Some(bundle) = bundle {
                child.env("NODE_EXTRA_CA_CERTS", scratch.0.join(bundle));
            }
            let output = tokio::task::spawn_blocking(move || child.output())
                .await
                .unwrap()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{case}: {stdout}\n{stderr}"
            );
            if matches!(
                case,
                "missing"
                    | "mixed"
                    | "bad-first"
                    | "removed-before-first"
                    | "pre-cancel-before-read"
            ) {
                assert!(stderr.contains("Ignoring extra certs"), "{case}: {stderr}");
            }
        }
        server.await.unwrap();
    })
    .await
    .unwrap();
}
