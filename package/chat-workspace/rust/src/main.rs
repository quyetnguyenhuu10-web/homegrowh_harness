//! Standalone Desktop Chat backend. The Desktop Host starts this executable
//! directly with the original --root-url contract, not a Node sidecar.
use hh_chat_backend::{
    backend::{
        endpoint_workspace::EndpointWorkspace,
        local_config::{Environment, resolve_chat_local_config},
        renderer_http::{RendererEvents, RendererHttp},
        root_endpoint_client::RootEndpointClient,
    },
    dependencies::error_contract::{HhError, WireHhError},
};
use std::{
    io::{self, Read, Write},
    sync::Arc,
};
type R<T> = Result<T, WireHhError>;
fn fault(operation: &str, message: &str) -> WireHhError {
    HhError::new("chat_workspace", operation, "validation_error", message).into()
}
fn std_error(operation: &str, e: &(impl std::error::Error + 'static)) -> WireHhError {
    HhError::from_std_error("chat_workspace", operation, e).into()
}
#[cfg(windows)]
fn parent_pipe() -> bool {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetStdHandle(which: u32) -> *mut c_void;
        fn GetFileType(handle: *mut c_void) -> u32;
    }
    // FILE_TYPE_PIPE, not a console or redirected regular file.
    unsafe { GetFileType(GetStdHandle((-10i32) as u32)) == 3 }
}
#[cfg(unix)]
fn parent_pipe() -> bool {
    use std::os::unix::fs::FileTypeExt;
    std::fs::metadata("/dev/fd/0").is_ok_and(|m| m.file_type().is_fifo())
}
#[cfg(not(any(windows, unix)))]
fn parent_pipe() -> bool {
    false
}

async fn signal() -> io::Result<()> {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {result=tokio::signal::ctrl_c()=>result,_=term.recv()=>Ok(())}
    }
    #[cfg(windows)]
    {
        let mut brk = tokio::signal::windows::ctrl_break()?;
        tokio::select! {result=tokio::signal::ctrl_c()=>result,_=brk.recv()=>Ok(())}
    }
    #[cfg(not(any(windows, unix)))]
    {
        tokio::signal::ctrl_c().await
    }
}
async fn stop() -> R<()> {
    if !parent_pipe() {
        return signal().await.map_err(|e| std_error("service_stop", &e));
    }
    // Inherited stdin is a synchronous OS pipe on Windows. A single blocking
    // reader waits for parent EOF, with no process or pipe status polling.
    let (tx, rx) = tokio::sync::oneshot::channel();
    let thread = std::thread::Builder::new()
        .name("chat-parent-eof".into())
        .spawn(move || {
            let mut buffer = [0u8; 4096];
            let result = (|| {
                let mut input = io::stdin().lock();
                loop {
                    match input.read(&mut buffer) {
                        Ok(0) => return Ok(()),
                        Ok(_) => {}
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                        Err(e) => return Err(e),
                    }
                }
            })();
            let _ = tx.send(result);
        })
        .map_err(|e| std_error("service_stop", &e))?;
    tokio::select! {
        result=rx=>{
            thread.join().map_err(|_|fault("service_stop","Parent EOF reader failed"))?;
            result.map_err(|e|std_error("service_stop",&e))?.map_err(|e|std_error("service_stop",&e))
        }
        result=signal()=>{
            // The stdin pipe belongs to this executable, and the process
            // exits after closing its actual service owners. Do not wait
            // for a still-open parent pipe when a termination signal arrives.
            drop(thread);
            result.map_err(|e|std_error("service_stop",&e))
        }
    }
}
async fn run(
    local: hh_chat_backend::backend::local_config::ChatLocalConfig,
    root: RootEndpointClient,
    port: u16,
    extension_host: Arc<hh_chat_backend::backend::extension_host::ExtensionHost>,
) -> R<()> {
    let events = Arc::new(RendererEvents::new());
    let sink = events.clone();
    let workspace = EndpointWorkspace::new_with_extension_host(local, Arc::new(root), Arc::new(move |v| sink.emit(v)), extension_host);
    let listener = RendererHttp::start(workspace.clone(), events, port).await?;
    let ready = serde_json::json!({"type":"chat_control_ready","url":listener.url()});
    let ready_result = (|| -> io::Result<()> {
        let mut output = io::stdout().lock();
        writeln!(output, "{ready}")?;
        output.flush()
    })();
    let mut errors = vec![];
    if let Err(e) = ready_result {
        errors.push(std_error("service_ready", &e));
    } else {
        let result = tokio::select! {r=stop()=>r,r=listener.wait_stopped()=>r};
        if let Err(e) = result {
            errors.push(e);
        }
    }
    if let Err(e) = listener.close().await {
        errors.push(e);
    }
    if let Err(e) = workspace.close().await {
        errors.push(e);
    }
    match errors.len() {
        0 => Ok(()),
        1 => Err(errors.remove(0)),
        _ => {
            let mut e = fault("service", "Chat backend cleanup failed");
            e.causes = errors;
            Err(e)
        }
    }
}
fn start() -> R<()> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    if args.len() != 2 || args[0] != "--root-url" {
        return Err(fault(
            "configuration",
            "Expected --root-url followed by the configured Root API origin",
        ));
    }
    let endpoint = args[1]
        .to_str()
        .ok_or_else(|| fault("configuration", "Invalid Root API origin"))?;
    let token = std::env::var("HH_ROOT_API_TOKEN").ok();
    let extension_token = std::env::var("HH_CHAT_EXTENSION_HOST_TOKEN").ok();
    let extension_url = std::env::var("HH_CHAT_EXTENSION_HOST_URL").ok();
    // Single-threaded process entrypoint: consume the secret before runtime
    // or any Native child is started. No process-wide mutation after threads.
    unsafe {
        std::env::remove_var("HH_ROOT_API_TOKEN");
        std::env::remove_var("HH_CHAT_EXTENSION_HOST_TOKEN");
        std::env::remove_var("HH_CHAT_EXTENSION_HOST_URL");
    }
    let root = RootEndpointClient::new(endpoint, token.as_deref())?;
    let env: Environment = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    let entry = std::env::current_exe().map_err(|e| std_error("configuration", &e))?;
    let local = resolve_chat_local_config(
        entry
            .to_str()
            .ok_or_else(|| fault("configuration", "Invalid local executable path"))?,
        &env,
    )?;
    let port = match env.get("HH_CHAT_HTTP_PORT") {
        None => 0,
        Some(s) => s
            .trim()
            .parse::<u16>()
            .map_err(|_| fault("host_models", "Chat requires a valid local listener port"))?,
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| std_error("service", &e))?;
    let extension_host = hh_chat_backend::backend::extension_host::ExtensionHost::new(extension_token,extension_url)?;
    runtime.block_on(run(local, root, port, extension_host))
}
fn main() {
    if let Err(e) = start() {
        eprintln!("{}", serde_json::to_string(&e).expect("wire error"));
        std::process::exit(1);
    }
}
