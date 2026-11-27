//! Explicit agent-requested npm build. No runtime manifest or plugin loader.
use crate::{
    error::{HhError, HostResult, fault, system},
    extensions::Config,
};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
};
const BUILD: &str = "extension_build";
const BUILD_DEADLINE: Duration = Duration::from_secs(300);
const LOG_LIMIT: usize = 12000;
fn package_problem(op: &str, msg: &str, name: &str) -> HhError {
    fault(op, msg, vec![json!({"directory":name})])
}
pub async fn package_directory(root: &Path, name: &str, operation: &str) -> HostResult<PathBuf> {
    if name.is_empty()
        || !name.bytes().next().is_some_and(|b| b.is_ascii_lowercase())
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err(package_problem(
            operation,
            "Invalid extension package directory",
            name,
        ));
    }
    let plugins = tokio::fs::canonicalize(root.join("plugins"))
        .await
        .map_err(|e| system(operation, e, Value::Null))?;
    let path = tokio::fs::canonicalize(plugins.join(name))
        .await
        .map_err(|e| system(operation, e, json!({"directory":name})))?;
    if path == plugins || !path.starts_with(&plugins) {
        return Err(package_problem(
            operation,
            "Extension package escapes plugins directory",
            name,
        ));
    }
    Ok(path)
}
pub async fn package_file(
    directory: &Path,
    relative: &Path,
    operation: &str,
) -> HostResult<PathBuf> {
    if relative.is_absolute()
        || relative.components().any(|part| {
            matches!(
                part,
                std::path::Component::ParentDir
                    | std::path::Component::Prefix(_)
                    | std::path::Component::RootDir
            )
        })
    {
        return Err(fault(
            operation,
            "Extension file escapes its package",
            vec![],
        ));
    }
    let file = tokio::fs::canonicalize(directory.join(relative))
        .await
        .map_err(|e| system(operation, e, json!({"path":relative})))?;
    if file == directory || !file.starts_with(directory) {
        return Err(fault(
            operation,
            "Extension file escapes its package",
            vec![],
        ));
    }
    Ok(file)
}
async fn read_json(directory: &Path, name: &str, op: &str) -> HostResult<Value> {
    let path = package_file(directory, Path::new(name), op).await?;
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| system(op, e, json!({"path":path,"api":"read"})))?;
    // Do not include raw manifest text or parser excerpts in errors.
    serde_json::from_slice(&bytes).map_err(|e| {
        let mut error = fault(op, "Invalid package JSON", vec![json!({
            "path":path,"api":"JSON.parse","line":e.line(),"column":e.column(),"category":format!("{:?}",e.classify())
        })]);
        error.kind = "validation_error".into();
        error
    })
}

fn validate_build_script(manifest: &Value, id: &str) -> HostResult<()> {
    if !manifest
        .pointer("/scripts/build")
        .and_then(Value::as_str)
        .is_some_and(|s| {
            s.chars()
                .any(|c| !(c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')))
        })
    {
        return Err(fault(
            BUILD,
            "Extension package has no build script",
            vec![json!({"extensionId":id})],
        ));
    }
    Ok(())
}

struct BuildRuntime {
    node: PathBuf,
    npm: PathBuf,
    node_directory: PathBuf,
    packaged: bool,
}

async fn is_file(path: &Path) -> bool {
    tokio::fs::metadata(path).await.is_ok_and(|m| m.is_file())
}

async fn resolve_build_runtime(config: &Config, id: &str) -> HostResult<BuildRuntime> {
    let missing = |message| fault(BUILD, message, vec![json!({"extensionId":id})]);
    if let Some(runtime) = std::env::var_os("HH_EXECUTABLE_DIR") {
        if !runtime.is_empty() {
            let dir = PathBuf::from(runtime).join("node");
            let node = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
            let npm = dir.join("node_modules/npm/bin/npm-cli.js");
            if !dir.is_absolute() || !is_file(&node).await || !is_file(&npm).await {
                return Err(missing("Packaged Node/npm runtime is missing"));
            }
            return Ok(BuildRuntime {
                node,
                npm,
                node_directory: dir,
                packaged: true,
            });
        }
    }
    let node = config.node.clone();
    if !node.is_absolute() || !is_file(&node).await {
        return Err(missing("Explicit Node runtime is missing"));
    }
    let dir = node
        .parent()
        .ok_or_else(|| missing("Explicit Node runtime is missing"))?
        .to_path_buf();
    let candidates = [
        std::env::var_os("npm_execpath").map(PathBuf::from),
        Some(dir.join("node_modules/npm/bin/npm-cli.js")),
        Some(dir.join("../lib/node_modules/npm/bin/npm-cli.js")),
        Some(dir.join("../share/nodejs/npm/bin/npm-cli.js")),
    ];
    for candidate in candidates.into_iter().flatten() {
        if candidate.is_absolute()
            && candidate.file_name().and_then(|name| name.to_str()) == Some("npm-cli.js")
            && is_file(&candidate).await
        {
            return Ok(BuildRuntime {
                node,
                npm: candidate,
                node_directory: dir,
                packaged: false,
            });
        }
    }
    Err(missing("Explicit npm CLI is missing"))
}

fn sensitive_env(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    [
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "CREDENTIAL",
        "COOKIE",
        "API_KEY",
        "APIKEY",
        "PRIVATE_KEY",
        "AUTHORIZATION",
        "_AUTH",
        "GRANT",
    ]
    .iter()
    .any(|part| key.contains(part))
        || matches!(
            key.as_str(),
            "HH_HOST_RUNTIME_URL" | "HH_VENDOR_URL" | "NODE_OPTIONS" | "NODE_PATH"
        )
}

#[derive(Default)]
struct Captured {
    // Keep only the last LOG_LIMIT bytes, regardless of child output volume.
    // Arbitrary extension output can include credentials, so its content is
    // never copied into a wire error; only counts are published.
    tail: Vec<u8>,
    bytes: u64,
}
impl Captured {
    fn push(&mut self, data: &[u8]) {
        self.bytes = self.bytes.saturating_add(data.len() as u64);
        let data = &data[data.len().saturating_sub(LOG_LIMIT)..];
        let excess = (self.tail.len() + data.len()).saturating_sub(LOG_LIMIT);
        self.tail.drain(..excess);
        self.tail.extend_from_slice(data);
    }
}
async fn capture(mut read: impl AsyncRead + Unpin) -> std::io::Result<Captured> {
    let mut result = Captured::default();
    let mut buffer = [0u8; 4096];
    loop {
        let count = read.read(&mut buffer).await?;
        if count == 0 {
            return Ok(result);
        }
        result.push(&buffer[..count]);
    }
}

fn build_exit(id: &str, status: ExitStatus, stdout: Captured, stderr: Captured) -> HostResult<()> {
    if status.success() {
        return Ok(());
    }
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    };
    #[cfg(not(unix))]
    let signal: Option<i32> = None;
    Err(fault(
        BUILD,
        "Extension build failed",
        vec![json!({
            "extensionId":id,"code":status.code(),"signal":signal,
            "output":"[omitted: extension output may contain credentials]",
            "stdoutBytes":stdout.bytes,"stderrBytes":stderr.bytes,
            "outputTruncated":stdout.bytes > LOG_LIMIT as u64 || stderr.bytes > LOG_LIMIT as u64
        })],
    ))
}

async fn stop_build(child: &mut Child, original: HhError) -> HhError {
    match child.kill().await {
        Ok(()) => original,
        Err(e) => crate::error::combined(
            BUILD,
            "Extension build and cleanup failed",
            vec![original, system(BUILD, e, json!({"api":"kill"}))],
        ),
    }
}

pub async fn build_extension_package(
    config: &Config,
    extension_id: &str,
    package_name: &str,
) -> HostResult<()> {
    let directory = package_directory(&config.root, package_name, BUILD).await?;
    let manifest = read_json(&directory, "package.json", BUILD).await?;
    validate_build_script(&manifest, extension_id)?;
    let runtime = resolve_build_runtime(config, extension_id).await?;
    let mut command = Command::new(&runtime.node);
    command
        .arg(&runtime.npm)
        .arg("run")
        .arg("build")
        .current_dir(&directory)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Do not send Host grants or credential environment variables to package scripts.
    for (key, _) in std::env::vars_os() {
        if sensitive_env(&key.to_string_lossy()) {
            command.env_remove(key);
        }
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let paths = std::iter::once(runtime.node_directory.clone()).chain(std::env::split_paths(&path));
    let joined = std::env::join_paths(paths).map_err(|_| {
        fault(
            BUILD,
            "Cannot construct Node runtime PATH",
            vec![json!({"extensionId":extension_id})],
        )
    })?;
    command.env("PATH", joined);
    if runtime.packaged {
        command.env_remove("ELECTRON_RUN_AS_NODE");
    } else {
        command.env("ELECTRON_RUN_AS_NODE", "1");
    }
    let packaged_compiler = config.root.join("node_modules/esbuild/lib/main.js");
    let dev_compiler = config
        .root
        .join("host/desktop/node_modules/esbuild/lib/main.js");
    command.env_remove("HH_EXTENSION_ESBUILD_MODULE");
    if is_file(&packaged_compiler).await {
        command.env("HH_EXTENSION_ESBUILD_MODULE", packaged_compiler);
    } else if is_file(&dev_compiler).await {
        command.env("HH_EXTENSION_ESBUILD_MODULE", dev_compiler);
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .spawn()
        .map_err(|e| system(BUILD, e, json!({"extensionId":extension_id,"api":"spawn"})))?;
    let stdout = child.stdout.take().expect("piped build stdout");
    let stderr = child.stderr.take().expect("piped build stderr");
    let completed = tokio::time::timeout(BUILD_DEADLINE, async {
        tokio::try_join!(child.wait(), capture(stdout), capture(stderr))
    })
    .await;
    match completed {
        Ok(Ok((status, stdout, stderr))) => build_exit(extension_id, status, stdout, stderr),
        Ok(Err(e)) => {
            let original = system(
                BUILD,
                e,
                json!({"extensionId":extension_id,"api":"wait/read"}),
            );
            Err(stop_build(&mut child, original).await)
        }
        Err(_) => {
            let mut original = fault(
                BUILD,
                "Extension build timed out",
                vec![json!({"extensionId":extension_id,"timeoutMs":300000})],
            );
            original.kind = "timeout".into();
            Err(stop_build(&mut child, original).await)
        }
    }
}
