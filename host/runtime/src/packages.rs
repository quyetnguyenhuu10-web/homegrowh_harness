//! Package validation and fixed build command. Resident lifecycle and
//! publication mutations remain with their respective owners.
use crate::{
    catalog::{Catalog, Spec},
    error::{HhError, HostResult, fault, system},
    execution::{ExecutionConfig, PluginWorker},
    residents::{Residents, has_api, package_directory, package_file, provides},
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

const INSTALL: &str = "extension_install";
const DEPLOY: &str = "extension_deploy";
const BUILD: &str = "extension_build";
const BUILD_DEADLINE: Duration = Duration::from_secs(300);
const LOG_LIMIT: usize = 12_000;

#[derive(Debug)]
pub struct GeneratedExtension {
    pub spec: Spec,
    pub toml: String,
    pub package_directory: PathBuf,
}

fn failure(op: &str, message: &str, data: Vec<Value>, cause: HhError) -> HhError {
    let mut error = fault(op, message, data);
    error.causes.push(cause);
    error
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

fn panel_assets<'a>(spec: &'a Spec, op: &str) -> HostResult<Vec<&'a str>> {
    if spec.view != "right.panel" {
        return Ok(Vec::new());
    }
    match (spec.script.as_deref(), spec.style.as_deref()) {
        (Some(script), Some(style)) if !script.is_empty() && !style.is_empty() => {
            Ok(vec![script, style])
        }
        _ => Err(fault(op, "Panel extension has no UI assets", vec![])),
    }
}

async fn check_assets(directory: &Path, spec: &Spec, op: &str) -> HostResult<()> {
    for file in panel_assets(spec, op)? {
        let relative = Path::new("dist").join(file);
        let asset = directory.join(&relative);
        let message = if op == INSTALL {
            "Extension adapter asset is missing"
        } else {
            "Published extension is missing its UI assets"
        };
        let data = if op == INSTALL {
            json!({"extensionId":spec.id,"asset":asset})
        } else {
            json!({"id":spec.id,"file":file})
        };
        let resolved = package_file(directory, &relative, op)
            .await
            .map_err(|e| failure(op, message, vec![data.clone()], e))?;
        let metadata = tokio::fs::metadata(&resolved).await.map_err(|e| {
            failure(
                op,
                message,
                vec![data.clone()],
                system(op, e, json!({"path":resolved,"api":"stat"})),
            )
        })?;
        if !metadata.is_file() {
            return Err(fault(op, message, vec![data]));
        }
    }
    Ok(())
}

fn validate_model_manifest(spec: &Spec, manifest: &Value) -> HostResult<()> {
    if !provides(manifest, &spec.id, &spec.capability) {
        return Err(fault(
            INSTALL,
            "Model extension does not provide the declared capability",
            vec![json!({"extensionId":spec.id,"capability":spec.capability})],
        ));
    }
    if spec.model_prefixes.is_empty()
        || !spec
            .requested_apis
            .iter()
            .any(|api| api == "chat_workspace.models.register")
    {
        return Err(fault(
            INSTALL,
            "Model extension has no approved registration request",
            vec![],
        ));
    }
    Ok(())
}

fn validate_handle(spec: &Spec, manifest: &Value) -> HostResult<()> {
    if manifest.get("id").and_then(Value::as_str) != Some(spec.id.as_str()) {
        return Err(fault(
            INSTALL,
            "Extension provider ID mismatch",
            vec![json!({"expected":spec.id,"actual":manifest.get("id").and_then(Value::as_str)})],
        ));
    }
    if !has_api(manifest, "uninstall") {
        return Err(fault(
            INSTALL,
            "Extension must declare the uninstall API",
            vec![json!({"extensionId":spec.id})],
        ));
    }
    Ok(())
}

fn validate_descriptor(spec: &Spec, descriptor: &Value) -> HostResult<()> {
    if descriptor.get("pluginId").and_then(Value::as_str) != Some(spec.id.as_str()) {
        return Err(fault(
            INSTALL,
            "Extension descriptor does not match its declaration",
            vec![json!({"extensionId":spec.id})],
        ));
    }
    Ok(())
}

pub async fn validate_extension_install(
    root: &Path,
    residents: &Residents,
    spec: &Spec,
    staged: Option<&PluginWorker>,
) -> HostResult<()> {
    let name = spec.directory.as_deref().unwrap_or(&spec.id);
    if spec.capability == "models.register" {
        let directory = package_directory(root, name, INSTALL).await?;
        let manifest = read_json(&directory, "plugin.json", INSTALL).await?;
        validate_model_manifest(spec, &manifest)?;
    }
    panel_assets(spec, INSTALL)?;
    let worker = match staged {
        Some(worker) => worker.clone(),
        None => residents.resolve(spec).await?,
    };
    if spec.view == "right.panel" {
        let directory = package_directory(root, name, INSTALL).await?;
        check_assets(&directory, spec, INSTALL).await?;
    }
    validate_handle(spec, &worker.manifest)?;
    if !has_api(&worker.manifest, "describe") {
        return Err(fault(
            "panel_invoke",
            "Plugin has no requested API",
            vec![json!({"name":"describe"})],
        ));
    }
    let descriptor = worker.invoke("describe", json!({})).await?;
    validate_descriptor(spec, &descriptor)
}

fn validate_publication_manifest(id: &str, spec: &Spec, manifest: &Value) -> HostResult<()> {
    if !manifest.get("execution").is_some_and(Value::is_object)
        || !provides(manifest, id, &spec.capability)
    {
        return Err(fault(
            DEPLOY,
            "Published extension manifest identity or capability mismatch",
            vec![json!({"id":id})],
        ));
    }
    if spec.logic_mode == "process" {
        let entry = manifest.pointer("/execution/entry").and_then(Value::as_str);
        if spec.process_entry.as_deref().is_none()
            || entry.map(|value| value.strip_prefix("./").unwrap_or(value))
                != spec.process_entry.as_deref()
        {
            return Err(fault(
                DEPLOY,
                "Published process entry disagrees with manifest",
                vec![json!({"id":id})],
            ));
        }
    }
    Ok(())
}

pub async fn read_generated_extension(
    root: &Path,
    catalog: &Catalog,
    id: &str,
    check_assets_now: bool,
) -> HostResult<GeneratedExtension> {
    let directory = package_directory(root, id, DEPLOY).await?;
    let declaration = package_file(&directory, Path::new("extension.toml"), DEPLOY).await?;
    if declaration != directory.join("extension.toml") {
        return Err(fault(
            DEPLOY,
            "Extension declaration is not a package-owned file",
            vec![json!({"id":id})],
        ));
    }
    let toml = tokio::fs::read_to_string(&declaration)
        .await
        .map_err(|e| system(DEPLOY, e, json!({"path":declaration,"api":"read"})))?;
    let manifest = read_json(&directory, "plugin.json", DEPLOY).await?;
    let spec = catalog.preview_publication(id, &toml)?;
    validate_publication_manifest(id, &spec, &manifest)?;
    if check_assets_now {
        check_assets(&directory, &spec, DEPLOY).await?;
    }
    Ok(GeneratedExtension {
        spec,
        toml,
        package_directory: directory,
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

async fn resolve_build_runtime(config: &ExecutionConfig, id: &str) -> HostResult<BuildRuntime> {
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
    config: &ExecutionConfig,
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

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct Fixture {
        root: PathBuf,
        directory: PathBuf,
        catalog: Catalog,
        source: String,
    }
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("hh-package-{}", Uuid::new_v4()));
            let directory = root.join("plugins/sample");
            std::fs::create_dir_all(directory.join("dist")).unwrap();
            std::fs::create_dir_all(root.join("configs")).unwrap();
            std::fs::create_dir_all(root.join("profile")).unwrap();
            let source = "version=1\n[[extension]]\nid=\"sample\"\nname=\"Sample\"\nversion=\"1.0\"\ndescription=\"Sample\"\nicon=\"package\"\nlocation=\"Right Panel\"\ncapability=\"panel.sample\"\nview=\"right.panel\"\nscript=\"sample.js\"\nstyle=\"sample.css\"\nlogic=\"process\"\nprocess_entry=\"dist/plugin.cjs\"\nprocess_order=\"parallel\"\n".to_owned();
            std::fs::write(directory.join("extension.toml"), &source).unwrap();
            std::fs::write(root.join("configs/extension.toml"), "version=1\n").unwrap();
            let catalog =
                Catalog::new(root.join("configs/extension.toml"), root.join("profile")).unwrap();
            let fixture = Self {
                root,
                directory,
                catalog,
                source,
            };
            fixture.write_manifest(json!({"id":"sample","execution":{"entry":"./dist/plugin.cjs"},"capabilities":{"provides":[{"capability":"panel.sample"}]}}));
            fixture
        }
        fn spec(&self) -> Spec {
            self.catalog
                .preview_publication("sample", &self.source)
                .unwrap()
        }
        fn write_manifest(&self, value: Value) {
            std::fs::write(self.directory.join("plugin.json"), value.to_string()).unwrap();
        }
        fn config(&self) -> ExecutionConfig {
            ExecutionConfig {
                root: self.root.clone(),
                node: self.root.join("missing-node"),
                runtime_config: self.root.join("unused.toml"),
                worker_script: self.root.join("unused-worker.mjs"),
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[tokio::test]
    async fn draft_validates_manifest_then_publication_requires_assets() {
        let f = Fixture::new();
        let draft = read_generated_extension(&f.root, &f.catalog, "sample", false)
            .await
            .unwrap();
        assert_eq!(draft.spec.id, "sample");
        assert_eq!(draft.toml, f.source);
        let missing = read_generated_extension(&f.root, &f.catalog, "sample", true)
            .await
            .unwrap_err();
        assert_eq!(
            missing.message,
            "Published extension is missing its UI assets"
        );
        assert_eq!(missing.causes[0].kind, "system_error");
        std::fs::write(f.directory.join("dist/sample.js"), "").unwrap();
        std::fs::create_dir(f.directory.join("dist/sample.css")).unwrap();
        assert_eq!(
            read_generated_extension(&f.root, &f.catalog, "sample", true)
                .await
                .unwrap_err()
                .message,
            "Published extension is missing its UI assets"
        );
        std::fs::remove_dir(f.directory.join("dist/sample.css")).unwrap();
        std::fs::write(f.directory.join("dist/sample.css"), "").unwrap();
        assert!(
            read_generated_extension(&f.root, &f.catalog, "sample", true)
                .await
                .is_ok()
        );

        f.write_manifest(json!({"id":"wrong","execution":{"entry":"dist/plugin.cjs"},"capabilities":{"provides":[{"capability":"panel.sample"}]}}));
        assert_eq!(
            read_generated_extension(&f.root, &f.catalog, "sample", false)
                .await
                .unwrap_err()
                .message,
            "Published extension manifest identity or capability mismatch"
        );
        f.write_manifest(json!({"id":"sample","execution":{"entry":"dist/other.cjs"},"capabilities":{"provides":[{"capability":"panel.sample"}]}}));
        assert_eq!(
            read_generated_extension(&f.root, &f.catalog, "sample", false)
                .await
                .unwrap_err()
                .message,
            "Published process entry disagrees with manifest"
        );
        assert!(
            read_generated_extension(&f.root, &f.catalog, "../sample", false)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn validation_rejects_model_capability_approval_assets_and_identity() {
        let f = Fixture::new();
        let mut spec = f.spec();
        let residents = Residents::new(f.config());
        spec.capability = "models.register".into();
        assert_eq!(
            validate_extension_install(&f.root, &residents, &spec, None)
                .await
                .unwrap_err()
                .message,
            "Model extension does not provide the declared capability"
        );
        f.write_manifest(
            json!({"id":"sample","capabilities":{"provides":[{"capability":"models.register"}]}}),
        );
        assert_eq!(
            validate_extension_install(&f.root, &residents, &spec, None)
                .await
                .unwrap_err()
                .message,
            "Model extension has no approved registration request"
        );
        spec.model_prefixes = vec!["sample".into()];
        spec.requested_apis = vec!["chat_workspace.models.register".into()];
        spec.script = None;
        assert_eq!(
            validate_extension_install(&f.root, &residents, &spec, None)
                .await
                .unwrap_err()
                .message,
            "Panel extension has no UI assets"
        );
        assert_eq!(
            validate_handle(&spec, &json!({"id":"wrong"}))
                .unwrap_err()
                .message,
            "Extension provider ID mismatch"
        );
        assert_eq!(
            validate_handle(&spec, &json!({"id":"sample","apis":[]}))
                .unwrap_err()
                .message,
            "Extension must declare the uninstall API"
        );
        assert_eq!(
            validate_descriptor(&spec, &json!({"pluginId":"wrong"}))
                .unwrap_err()
                .message,
            "Extension descriptor does not match its declaration"
        );
    }

    #[tokio::test]
    async fn build_rejects_missing_script_before_resolving_or_spawning_runtime() {
        let f = Fixture::new();
        std::fs::write(
            f.directory.join("package.json"),
            r#"{"scripts":{"build":"   "}}"#,
        )
        .unwrap();
        assert_eq!(
            build_extension_package(&f.config(), "sample", "sample")
                .await
                .unwrap_err()
                .message,
            "Extension package has no build script"
        );
        assert!(
            build_extension_package(&f.config(), "sample", "../sample")
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn malformed_manifest_has_structured_parser_facts_without_payload() {
        let f = Fixture::new();
        std::fs::write(
            f.directory.join("plugin.json"),
            r#"{"private-credential": invalid}"#,
        )
        .unwrap();
        let error = read_generated_extension(&f.root, &f.catalog, "sample", false)
            .await
            .unwrap_err();
        assert_eq!(error.kind, "validation_error");
        assert_eq!(error.data[0]["api"], "JSON.parse");
        assert!(
            !serde_json::to_string(&error)
                .unwrap()
                .contains("private-credential")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_declaration_alias_and_manifest_and_asset_escape() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        std::fs::rename(
            f.directory.join("extension.toml"),
            f.directory.join("other.toml"),
        )
        .unwrap();
        symlink(
            f.directory.join("other.toml"),
            f.directory.join("extension.toml"),
        )
        .unwrap();
        assert_eq!(
            read_generated_extension(&f.root, &f.catalog, "sample", false)
                .await
                .unwrap_err()
                .message,
            "Extension declaration is not a package-owned file"
        );
        std::fs::remove_file(f.directory.join("extension.toml")).unwrap();
        std::fs::rename(
            f.directory.join("other.toml"),
            f.directory.join("extension.toml"),
        )
        .unwrap();
        std::fs::rename(f.directory.join("plugin.json"), f.root.join("outside.json")).unwrap();
        symlink(f.root.join("outside.json"), f.directory.join("plugin.json")).unwrap();
        assert!(
            read_generated_extension(&f.root, &f.catalog, "sample", false)
                .await
                .is_err()
        );
        std::fs::remove_file(f.directory.join("plugin.json")).unwrap();
        std::fs::rename(f.root.join("outside.json"), f.directory.join("plugin.json")).unwrap();
        std::fs::write(f.root.join("outside.js"), "").unwrap();
        symlink(
            f.root.join("outside.js"),
            f.directory.join("dist/sample.js"),
        )
        .unwrap();
        assert!(
            read_generated_extension(&f.root, &f.catalog, "sample", true)
                .await
                .is_err()
        );
    }

    #[test]
    fn bounded_log_tail_and_no_raw_output_in_error() {
        #[cfg(unix)]
        use std::os::unix::process::ExitStatusExt;
        #[cfg(windows)]
        use std::os::windows::process::ExitStatusExt;
        let mut logs = Captured::default();
        logs.push(&vec![b'x'; LOG_LIMIT * 2]);
        logs.push(b"private-credential");
        assert_eq!(logs.tail.len(), LOG_LIMIT);
        assert!(logs.tail.ends_with(b"private-credential"));
        assert_eq!(logs.bytes, (LOG_LIMIT * 2 + 18) as u64);
        #[cfg(any(unix, windows))]
        {
            let error = build_exit(
                "sample",
                ExitStatus::from_raw(256),
                logs,
                Captured::default(),
            )
            .unwrap_err();
            let wire = serde_json::to_string(&error).unwrap();
            assert!(!wire.contains("private-credential"));
            assert_eq!(error.data[0]["outputTruncated"], true);
        }
        assert!(sensitive_env("HH_HOST_RUNTIME_WEB_TOKEN"));
        assert!(sensitive_env("GITHUB_TOKEN"));
        assert!(!sensitive_env("PATH"));
    }
}
