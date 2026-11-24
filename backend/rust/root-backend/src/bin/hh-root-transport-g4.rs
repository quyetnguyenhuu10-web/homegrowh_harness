//! G4 transport-only executable, NOT the production Root Backend.
//!
//! All unimplemented business routes fail closed. It is useful for real
//! Windows HTTP/TLS/SSE verification without launching TypeScript or Native.

use std::fs;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::Arc;

use hh_root_backend::catalog::{Catalog, CatalogOperations};
use hh_root_backend::http::ListenerConfig;
use hh_root_backend::transport::{RootHttpOptions, RootHttpServer, RootOperations, TlsIdentity};
use tokio_rustls::rustls::pki_types::PrivateKeyDer;

struct ParsedArgs {
    listener: ListenerConfig,
    tls: Option<TlsIdentity>,
    catalog: Option<(PathBuf, PathBuf)>,
}

fn parse_args() -> Result<ParsedArgs, String> {
    let mut host = "127.0.0.1".to_owned();
    let mut port: u16 = 0;
    let mut token = None;
    let mut cert_path = None;
    let mut key_path = None;
    let mut database_root = None;
    let mut catalog_path = None;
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
    let catalog = match (database_root, catalog_path) {
        (None, None) => None,
        (Some(root), Some(index)) => Some((root, index)),
        _ => return Err("--database-root and --catalog-db must both be provided".into()),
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
    })
}

#[tokio::main]
async fn main() {
    let ParsedArgs {
        listener,
        tls,
        catalog,
    } = match parse_args() {
        Ok(result) => result,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(2);
        }
    };
    let operations: Option<Arc<dyn RootOperations>> = match catalog {
        Some((root, index)) => match Catalog::open(root, index) {
            Ok(catalog) => Some(Arc::new(CatalogOperations::new(catalog))),
            Err(error) => {
                eprintln!("{}", error.to_json());
                std::process::exit(1);
            }
        },
        None => None,
    };
    let catalog_installed = operations.is_some();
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
        "G4 partial Root listener at {} (Catalog/history/terminal persistence: {}; Native Send/Delete: unavailable)",
        server.local_addr(),
        if catalog_installed { "SQLite" } else { "not installed" }
    );
    if let Err(error) = tokio::signal::ctrl_c().await {
        eprintln!("Cannot wait for shutdown signal: {error}");
        std::process::exit(1);
    }
    if let Err(error) = server.close().await {
        eprintln!("{}", error.to_json());
        std::process::exit(1);
    }
}
