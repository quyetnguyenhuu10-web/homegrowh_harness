//! Root executable. Installation mode enables composed business operations;
//! standalone catalog/transport mode remains available for diagnostics.

use std::fs;
use std::io::{Cursor, Write};
use std::path::PathBuf;
use std::sync::Arc;

use hh_root_backend::catalog::{Catalog, CatalogOperations};
use hh_root_backend::coordinator::RootCoordinator;
use hh_root_backend::http::ListenerConfig;
use hh_root_backend::static_config::{ConfigOverrides, RootConfig};
use hh_root_backend::transport::{RootHttpOptions, RootHttpServer, RootOperations, TlsIdentity};
use tokio_rustls::rustls::pki_types::PrivateKeyDer;

struct ParsedArgs {
    listener: ListenerConfig,
    tls: Option<TlsIdentity>,
    catalog: Option<(PathBuf, PathBuf)>,
    installation: Option<RootConfig>,
    supervised: bool,
    retry_maximum: u8,
    migrate_history_tool_index: Option<String>,
}

fn parse_args() -> Result<ParsedArgs, String> {
    let mut host = "127.0.0.1".to_owned();
    let mut port: u16 = 0;
    let mut token = std::env::var("HH_ROOT_API_TOKEN")
        .ok()
        .filter(|s| !s.is_empty());
    std::env::remove_var("HH_ROOT_API_TOKEN");
    let mut cert_path = None;
    let mut key_path = None;
    let mut database_root = None;
    let mut catalog_path = None;
    let mut installation = None;
    let mut runtime_path = None;
    let mut protocol_path = None;
    let mut supervised = false;
    let mut retry_maximum = 0;
    let mut migrate_history_tool_index = None;
    let mut args = std::env::args().skip(1);
    while let Some(key) = args.next() {
        let value = args
            .next()
            .ok_or_else(|| format!("Missing value for {key}"))?;
        match key.as_str() {
            "--host" => host = value,
            "--port" => port = value.parse().map_err(|_| "Port must be u16".to_owned())?,
            "--token" => token = Some(value),
            "--tls-cert" => cert_path = Some(value),
            "--tls-key" => key_path = Some(value),
            "--database-root" => database_root = Some(PathBuf::from(value)),
            "--catalog-db" => catalog_path = Some(PathBuf::from(value)),
            "--installation" => installation = Some(PathBuf::from(value)),
            "--runtime-config" => runtime_path = Some(PathBuf::from(value)),
            "--protocol-registry" => protocol_path = Some(PathBuf::from(value)),
            "--migrate-history-tool-index" => migrate_history_tool_index = Some(value),
            "--supervised" if value == "true" => supervised = true,
            "--max-request-retries" => {
                retry_maximum = value
                    .parse::<u8>()
                    .ok()
                    .filter(|n| *n <= 5)
                    .ok_or_else(|| "Request retries must be between 0 and 5".to_owned())?;
            }
            _ => return Err(format!("Unknown argument {key}")),
        }
    }
    let tls = match (cert_path, key_path) {
        (None, None) => None,
        (Some(cert), Some(key)) => {
            let certs = rustls_pemfile::certs(&mut Cursor::new(
                fs::read(&cert).map_err(|e| format!("Cannot read TLS cert {cert}: {e}"))?,
            ))
            .map(|result| result.map(|cert| cert.to_vec()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Invalid TLS certificates: {e}"))?;
            let private_key = rustls_pemfile::private_key(&mut Cursor::new(
                fs::read(&key).map_err(|e| format!("Cannot read TLS key {key}: {e}"))?,
            ))
            .map_err(|e| format!("Invalid TLS key: {e}"))?
            .ok_or_else(|| "Missing TLS private key".to_owned())?;
            let pkcs8 = match private_key {
                PrivateKeyDer::Pkcs8(value) => value.secret_pkcs8_der().to_vec(),
                _ => return Err("TLS private key must use PKCS#8 PEM".into()),
            };
            Some(TlsIdentity {
                certificates_der: certs,
                private_key_pkcs8_der: pkcs8,
            })
        }
        _ => return Err("--tls-cert and --tls-key must both be provided".into()),
    };
    let installation = installation
        .map(|root| {
            let mut config = RootConfig::load(
                &root,
                ConfigOverrides {
                    runtime_path,
                    database_root: database_root.clone(),
                    catalog_db_path: catalog_path.clone(),
                    backend_config_path: None,
                },
            )
            .map_err(|e| e.to_json())?;
            if let Some(path) = protocol_path {
                config.protocol_path = std::env::current_dir()
                    .map_err(|e| e.to_string())?
                    .join(path);
            }
            Ok::<_, String>(config)
        })
        .transpose()?;
    let catalog = if installation.is_some() {
        None
    } else {
        match (database_root, catalog_path) {
            (None, None) => None,
            (Some(root), Some(index)) => Some((root, index)),
            _ => return Err("--database-root and --catalog-db must both be provided".into()),
        }
    };
    Ok(ParsedArgs {
        listener: ListenerConfig {
            host,
            port,
            token,
            tls_enabled: tls.is_some(),
        },
        tls,
        catalog,
        installation,
        supervised,
        retry_maximum,
        migrate_history_tool_index,
    })
}

#[tokio::main]
async fn main() {
    let ParsedArgs {
        listener,
        tls,
        catalog,
        installation,
        supervised,
        retry_maximum,
        migrate_history_tool_index,
    } = match parse_args() {
        Ok(result) => result,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(2);
        }
    };
    if let Some(conversation_id) = migrate_history_tool_index {
        // Explicit maintenance mode: run with Root stopped. No listener,
        // native process, provider call or history read starts migration.
        let locators = installation.as_ref().map(|config|
            (config.database_root.clone(),config.catalog_db_path.clone())).or_else(||catalog.clone());
        let Some((root,index)) = locators else {
            eprintln!("History identity migration requires explicit catalog or installation paths");
            std::process::exit(2);
        };
        let result = (|| {
            let catalog = Catalog::open(root,index)?;
            let owner = catalog.owner(&conversation_id)?;
            let store = hh_root_backend::event_store::ConversationEventStore::open(&owner)?;
            store.migrate_history_tool_index()
        })();
        match result {
            Ok(()) => println!("{}",serde_json::json!({"type":"history_tool_index_migrated","conversationId":conversation_id})),
            Err(error) => { eprintln!("{}",error.to_json()); std::process::exit(1); }
        }
        return;
    }
    let composed = installation.is_some();
    let operations: Option<Arc<dyn RootOperations>> = if let Some(config) = installation {
        match RootCoordinator::open_with_retries(config, retry_maximum) {
            Ok(c) => Some(Arc::new(c)),
            Err(e) => {
                eprintln!("{}", e.to_json());
                std::process::exit(1);
            }
        }
    } else {
        match catalog {
            Some((root, index)) => match Catalog::open(root, index) {
                Ok(catalog) => Some(Arc::new(CatalogOperations::new(catalog))),
                Err(error) => {
                    eprintln!("{}", error.to_json());
                    std::process::exit(1);
                }
            },
            None => None,
        }
    };
    let catalog_installed = operations.is_some();
    let tls_enabled = tls.is_some();
    let mut server = match RootHttpServer::open(RootHttpOptions {
        listener,
        tls,
        operations,
    })
    .await
    {
        Ok(server) => server,
        Err(error) => {
            eprintln!("{}", error.to_json());
            std::process::exit(1);
        }
    };
    println!(
        "G4 Root listener at {} (Catalog/history/terminal persistence: {}; Native Send: {}; unsupported routes fail closed)",
        server.local_addr(),
        if catalog_installed { "SQLite" } else { "not installed" },
        if composed {"composed"}else{"not installed"}
    );
    // Supervised launchers wait for this actual bound-listener receipt,
    // never for a sequence of HTTP readiness probes.
    println!(
        "{}",
        serde_json::json!({
            "type": "root_control_ready",
            "url": format!("{}://{}", if tls_enabled { "https" } else { "http" }, server.local_addr())
        })
    );
    if let Err(error) = std::io::stdout().flush() {
        eprintln!("Cannot publish Root readiness: {error}");
        let _ = server.close().await;
        std::process::exit(1);
    }
    let stop = if supervised {
        let (tx, rx) = tokio::sync::oneshot::channel();
        // This thread is not a Tokio blocking task, so an open stdin does
        // not prevent runtime teardown when an OS signal wins the race.
        std::thread::spawn(move || {
            let mut line = String::new();
            let _ = std::io::stdin().read_line(&mut line);
            let _ = tx.send(());
        });
        tokio::select! {r=tokio::signal::ctrl_c()=>r,_=rx=>Ok(())}
    } else {
        tokio::signal::ctrl_c().await
    };
    if let Err(error) = stop {
        eprintln!("Cannot wait for shutdown signal: {error}");
        std::process::exit(1);
    }
    if let Err(error) = server.close().await {
        eprintln!("{}", error.to_json());
        std::process::exit(1);
    }
}
