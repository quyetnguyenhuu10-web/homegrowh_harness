use hh_host_runtime::{
    control::{open_agent_control, open_host_control},
    error::{HhError, HostResult, combined, fault, system},
    extension_client::ExtensionClient,
    extension_service::ExtensionService,
    extensions::Config,
    runtime::Runtime,
    workspace::Workspace,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::PathBuf,
    process::Stdio,
    sync::Arc,
};
use tokio::{io::{AsyncBufReadExt, BufReader},process::{Child,Command},time::{timeout,Duration}};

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
fn args(manager: bool) -> HostResult<HashMap<String, String>> {
    let mut input = std::env::args().skip(if manager {2} else {1});
    let mut args = HashMap::new();
    while let Some(key) = input.next() {
        if ![
            "--root",
            "--node",
            "--chat-model-url",
            "--runtime-config",
            "--profile",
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
fn eof_signal() -> tokio::sync::oneshot::Receiver<()> {
    let (tx, rx)=tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let mut input=std::io::stdin().lock();
        let mut bytes=[0u8;1024];
        loop { match input.read(&mut bytes) { Ok(0)|Err(_)=>break, Ok(_)=>{} } }
        let _=tx.send(());
    });
    rx
}
fn emit_ready(value: Value) -> HostResult<()> {
    let mut out=std::io::stdout().lock();
    writeln!(out,"{value}").and_then(|_|out.flush()).map_err(|e|system("host_runtime_ready",e,Value::Null))
}
async fn run_manager() -> HostResult<()> {
    let args=args(true)?;
    let required=|name:&str| args.get(name).map(String::as_str).ok_or_else(||argument_error("Missing manager argument"));
    // This process is deliberately given no Chat endpoint.
    if args.contains_key("--chat-model-url") {return Err(argument_error("Extension manager cannot depend on Workspace"));}
    let service=Arc::new(ExtensionService::new(Config {
        root:path(required("--root")?)?,
        node:path(required("--node")?)?,
        runtime_config:path(required("--runtime-config")?)?,
    },path(required("--profile")?)?)?);
    let host=grant("HH_HOST_RUNTIME_TOKEN")?;
    let agent_token=grant("HH_CHAT_EXTENSION_HOST_TOKEN")?;
    if host==agent_token{return Err(argument_error("Extension grants must be independent"));}
    let mut eof=eof_signal();
    let mut control=None;
    let mut agent=None;
    let result:HostResult<()>=async{
        service.start().await?;
        control=Some(open_host_control(service.clone(),&host,None).await?);
        agent=Some(open_agent_control(service.clone(),&agent_token).await?);
        if eof.try_recv().is_ok(){return Ok(());}
        emit_ready(json!({"type":"extension_manager_ready","url":control.as_ref().unwrap().url,"agentUrl":agent.as_ref().unwrap().url}))?;
        tokio::select! {_=&mut eof=>{},_=tokio::signal::ctrl_c()=>{}}
        Ok(())
    }.await;
    let mut failures=Vec::new();
    if let Err(e)=result{failures.push(e);}
    if let Some(control)=control{if let Err(e)=control.close().await{failures.push(e);}}
    if let Some(agent)=agent{if let Err(e)=agent.close().await{failures.push(e);}}
    if let Err(e)=service.shutdown().await{failures.push(e);}
    match failures.len(){0=>Ok(()),1=>Err(failures.remove(0)),_=>Err(combined("extension_manager","Extension startup or shutdown failed",failures))}
}
struct ManagerChild {
    child: Child,
    stdin: Option<tokio::process::ChildStdin>,
    agent_url: String,
    url: String,
}
impl ManagerChild {
    async fn start(root:&PathBuf,node:&PathBuf,config:&PathBuf,profile:&PathBuf,host:&str,agent:&str)->HostResult<Self>{
        let exe=std::env::current_exe().map_err(|e|system("extension_manager",e,Value::Null))?;
        let mut command=Command::new(exe);
        command.arg("--extension-manager").arg("--root").arg(root).arg("--node").arg(node)
            .arg("--runtime-config").arg(config).arg("--profile").arg(profile)
            .env_clear().env("HH_HOST_RUNTIME_TOKEN",host).env("HH_CHAT_EXTENSION_HOST_TOKEN",agent)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).kill_on_drop(true);
        // Only the two vendor-scoped Chat Frontend grants, never its Desktop
        // control bearer or Chat Backend endpoint, enter the app manager.
        for name in ["PATH","PATHEXT","SYSTEMROOT","WINDIR","SYSTEMDRIVE","TEMP","TMP","HOME","USERPROFILE","APPDATA","LOCALAPPDATA","PROGRAMDATA","PROGRAMFILES","PROGRAMFILES(X86)","LANG","LC_ALL","HH_EXECUTABLE_DIR","HH_VENDOR_URL","HH_VENDOR_CONTROL_GRANT","HH_VENDOR_FRONTEND_ORIGIN","HH_CODEX_FRONTEND_GRANT","HH_ANTIGRAVITY_FRONTEND_GRANT"] {
            if let Some(value)=std::env::var_os(name){command.env(name,value);}
        }
        let mut child=command.spawn().map_err(|e|system("extension_manager",e,Value::Null))?;
        let stdin=child.stdin.take();
        let mut stdout=BufReader::new(child.stdout.take().expect("piped stdout"));
        let ready=timeout(Duration::from_secs(55),async{
            let mut line=String::new();
            let n=stdout.read_line(&mut line).await.map_err(|e|system("extension_manager",e,Value::Null))?;
            if n==0||n>4096{return Err(argument_error("Invalid extension manager readiness"));}
            let value:Value=serde_json::from_str(&line).map_err(|_|argument_error("Invalid extension manager readiness JSON"))?;
            if value["type"]!="extension_manager_ready"{return Err(argument_error("Unexpected extension manager readiness"));}
            let url=value["url"].as_str().ok_or_else(||argument_error("Missing extension manager endpoint"))?.to_string();
            let agent_url=value["agentUrl"].as_str().ok_or_else(||argument_error("Missing extension agent endpoint"))?.to_string();
            ExtensionClient::new(&url,host.into())?;
            let parsed=url::Url::parse(&agent_url).map_err(|_|argument_error("Invalid extension agent endpoint"))?;
            if parsed.scheme()!="http"||parsed.host_str()!=Some("127.0.0.1")||parsed.port().is_none()||parsed.path()!="/extension-control"||parsed.query().is_some()||parsed.fragment().is_some()||!parsed.username().is_empty()||parsed.password().is_some(){
                return Err(argument_error("Invalid extension agent endpoint"));
            }
            Ok((url,agent_url))
        }).await;
        let (url,agent_url)=match ready{
            Ok(Ok(v))=>v,
            result=>{
                drop(stdin);
                if timeout(Duration::from_secs(12),child.wait()).await.is_err(){let _=child.kill().await;}
                return Err(match result{Ok(Err(e))=>e,_=>argument_error("Extension manager readiness timeout")});
            }
        };
        tokio::spawn(async move{let _=tokio::io::copy(&mut stdout,&mut tokio::io::sink()).await;});
        Ok(Self{child,stdin,agent_url,url})
    }
    async fn close(&mut self)->HostResult<()> {
        self.stdin.take();
        let status=match timeout(Duration::from_secs(30),self.child.wait()).await{
            Ok(result)=>result.map_err(|e|system("extension_manager_shutdown",e,Value::Null))?,
            Err(_)=>{let _=self.child.kill().await;return Err(argument_error("Extension manager shutdown timeout"));}
        };
        if status.success(){Ok(())}else{Err(argument_error("Extension manager exited unsuccessfully"))}
    }
}
fn path(value: &str) -> HostResult<PathBuf> {
    std::path::absolute(value).map_err(|e| system("host_runtime", e, Value::Null))
}

async fn run() -> HostResult<()> {
    let args = args(false)?;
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
    let mut eof_rx = std::pin::pin!(eof_signal());
    let mut manager=ManagerChild::start(&root,&node,&runtime_config,&profile,&host_token,&extension_token).await?;
    let runtime = Arc::new(Runtime::new(ExtensionClient::new(&manager.url,host_token.clone())?,workspace));
    let mut control = None;
    let mut attached = false;
    let started: HostResult<()> = async {
        runtime.launch_workspace().await?;
        // Record attempt before waiting for a receipt: a lost response may
        // have committed the URL, so cleanup must still attempt detach once.
        attached = true;
        runtime
            .register_host(
                Some(&manager.agent_url),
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
                tokio::select! {_=&mut eof_rx=>{}, _=tokio::signal::ctrl_c()=>{}, result=manager.child.wait()=>{
                    failures.push(argument_error(if result.is_ok(){"Extension manager exited before Host"}else{"Extension manager wait failed"}));
                }}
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
    if let Err(e) = manager.close().await {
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
    let result=if std::env::args().nth(1).as_deref()==Some("--extension-manager"){run_manager().await}else{run().await};
    if let Err(error) = result {
        eprintln!("{}", serde_json::to_string(&error).expect("HHError schema"));
        std::process::exit(1);
    }
}
