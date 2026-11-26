use hh_host_runtime::{
    control::{open_agent_control, open_host_control},
    error::{HhError, HostResult, combined, fault, system},
    execution::ExecutionConfig,
    runtime::Runtime,
    workspace::Workspace,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::PathBuf,
    sync::Arc,
};

fn argument_error(message: &str) -> HhError {
    fault("host_runtime", message, vec![])
}
fn grant(name: &str) -> HostResult<String> {
    let token = std::env::var(name)
        .map_err(|_| argument_error("Host Runtime requires supervisor-owned grants"))?;
    if token.len() != 64
        || !token
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(argument_error("Invalid supervisor-owned grant"));
    }
    Ok(token)
}
fn args() -> HostResult<HashMap<String, String>> {
    let mut input = std::env::args().skip(1);
    let mut args = HashMap::new();
    while let Some(key) = input.next() {
        if ![
            "--root",
            "--node",
            "--chat-model-url",
            "--runtime-config",
            "--profile",
            "--worker-script",
        ]
        .contains(&key.as_str())
            || args.contains_key(&key)
        {
            return Err(argument_error("Invalid or duplicate Host Runtime argument"));
        }
        let value = input
            .next()
            .filter(|v| !v.is_empty() && !v.starts_with("--"))
            .ok_or_else(|| argument_error("Missing Host Runtime argument"))?;
        args.insert(key, value);
    }
    Ok(args)
}
fn path(value: &str) -> HostResult<PathBuf> {
    std::path::absolute(value).map_err(|e| system("host_runtime", e, Value::Null))
}

async fn run() -> HostResult<()> {
    let args = args()?;
    let required = |name: &str| {
        args.get(name)
            .map(String::as_str)
            .ok_or_else(|| argument_error("Missing required Host Runtime argument"))
    };
    let root = path(required("--root")?)?;
    let node = path(required("--node")?)?;
    let runtime_config = match args.get("--runtime-config") {
        Some(p) => path(p)?,
        None => root.join("configs/runtimev2.toml"),
    };
    let profile = match args.get("--profile") {
        Some(p) => path(p)?,
        None => root.join("host/desktop/.local/profile"),
    };
    let worker_script = match args.get("--worker-script") {
        Some(p) => path(p)?,
        None => root.join("host/runtime/runtime/execution_worker.mjs"),
    };
    let workspace = Workspace::new(required("--chat-model-url")?)?;
    let extension_token = grant("HH_CHAT_EXTENSION_HOST_TOKEN")?;
    let host_token = grant("HH_HOST_RUNTIME_TOKEN")?;
    let web_token = match std::env::var("HH_HOST_RUNTIME_WEB_TOKEN") {
        Ok(_) => Some(grant("HH_HOST_RUNTIME_WEB_TOKEN")?),
        Err(std::env::VarError::NotPresent) => None,
        Err(_) => return Err(argument_error("Invalid Web Host grant")),
    };
    if extension_token == host_token
        || web_token
            .as_ref()
            .is_some_and(|t| t == &host_token || t == &extension_token)
    {
        return Err(argument_error("Host grants must be independent"));
    }
    // stdin EOF is authoritative supervisor shutdown, not a polling loop.
    // Use a detached OS reader: Tokio stdin's blocking task would otherwise
    // prevent process exit on an early startup failure while stdin is open.
    let (eof_tx, eof_rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let mut buffer = [0u8; 1024];
        loop {
            match input.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
        let _ = eof_tx.send(());
    });
    let mut eof_rx = std::pin::pin!(eof_rx);
    let runtime = Arc::new(
        Runtime::new(
            ExecutionConfig {
                root,
                node,
                runtime_config,
                worker_script,
            },
            profile,
            workspace,
        )
        .await?,
    );
    let mut agent = None;
    let mut control = None;
    let mut attached = false;
    let started: HostResult<()> = async {
        agent = Some(open_agent_control(runtime.clone(), &extension_token).await?);
        runtime.launch_workspace().await?;
        // Record attempt before waiting for a receipt: a lost response may
        // have committed the URL, so cleanup must still attempt detach once.
        attached = true;
        runtime
            .register_host(
                Some(&agent.as_ref().expect("agent bound").url),
                &extension_token,
            )
            .await?;
        runtime.restore_models().await?;
        control =
            Some(open_host_control(runtime.clone(), &host_token, web_token.as_deref()).await?);
        Ok(())
    }
    .await;
    let mut failures = Vec::new();
    if let Err(e) = started {
        failures.push(e);
    } else {
        let ready =
            json!({"type":"host_runtime_ready","url":control.as_ref().expect("control ready").url});
        // If EOF occurred during startup, settle all started owners without
        // advertising a service that is already closing.
        let stopped =
            tokio::select! {biased; _=&mut eof_rx=>true, _=tokio::task::yield_now()=>false};
        if !stopped {
            let output = (|| -> std::io::Result<()> {
                let mut out = std::io::stdout().lock();
                writeln!(out, "{ready}")?;
                out.flush()
            })();
            if let Err(e) = output {
                failures.push(system("host_runtime_ready", e, Value::Null));
            } else {
                tokio::select! {_=&mut eof_rx=>{}, _=tokio::signal::ctrl_c()=>{}}
            }
        }
    }
    if let Some(control) = control.take() {
        if let Err(e) = control.close().await {
            failures.push(e);
        }
    }
    if attached {
        if let Err(e) = runtime.register_host(None, &extension_token).await {
            failures.push(e);
        }
    }
    if let Some(agent) = agent.take() {
        if let Err(e) = agent.close().await {
            failures.push(e);
        }
    }
    if let Err(e) = runtime.shutdown().await {
        failures.push(e);
    }
    match failures.len() {
        0 => Ok(()),
        1 => Err(failures.remove(0)),
        _ => Err(combined(
            "host_runtime",
            "Host Runtime startup or cleanup failed",
            failures,
        )),
    }
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("{}", serde_json::to_string(&error).expect("HHError schema"));
        std::process::exit(1);
    }
}
