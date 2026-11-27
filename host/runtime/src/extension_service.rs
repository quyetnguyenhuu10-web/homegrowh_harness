//! Acyclic extension service. This process has no Workspace client or
//! Desktop dependency. Both consumers call the same independent app owner.
use crate::{
    control::{AgentControlPort, ControlFuture, HostControlPort},
    error::{HostResult, fault},
    extensions::{Config, Extensions},
    packages,
};
use serde_json::{Value, json};
use base64::Engine as _;
use std::{collections::{BTreeMap,BTreeSet},path::PathBuf,io::Write};
use tokio::sync::Mutex;

pub struct ExtensionService {
    extensions: Extensions,
    config: Config,
    deploy: Mutex<()>,
    installed: Mutex<BTreeSet<String>>,
    metadata: Mutex<BTreeMap<String,Value>>,
    state_path: PathBuf,
}
impl ExtensionService {
    pub fn new(config: Config,profile: PathBuf) -> HostResult<Self> {
        let extensions=Extensions::new(config.clone())?;
        let state_path=profile.join("extensions-installed.json");
        let installed=match std::fs::read(&state_path) {
            Ok(bytes)=>{
                let data:Value=serde_json::from_slice(&bytes).map_err(|_|fault("extension_install","Invalid installation state",vec![]))?;
                if data["version"]!=1{return Err(fault("extension_install","Unknown installation state version",vec![]));}
                let list=data["installed"].as_array().ok_or_else(||fault("extension_install","Invalid installed list",vec![]))?;
                let mut ids=BTreeSet::new();
                for id in list {
                    let id=id.as_str().filter(|id|!id.is_empty()).ok_or_else(||fault("extension_install","Invalid installed identity",vec![]))?;
                    if !ids.insert(id.to_owned()){return Err(fault("extension_install","Duplicate installed identity",vec![]));}
                }
                ids
            }
            Err(e) if e.kind()==std::io::ErrorKind::NotFound=>extensions.ids().map(str::to_owned).collect(),
            Err(e)=>return Err(crate::error::system("extension_install",e,Value::Null)),
        };
        Ok(Self { extensions, config, deploy: Mutex::new(()), installed:Mutex::new(installed),metadata:Mutex::new(BTreeMap::new()),state_path })
    }
    pub async fn start(&self) -> HostResult<()> {
        self.extensions.start_all().await?;
        self.refresh_metadata().await?;
        let installed=self.installed.lock().await;
        for id in self.extensions.ids() {if !installed.contains(id){self.extensions.stop(id).await?;}}
        Ok(())
    }
    pub async fn shutdown(&self) -> HostResult<()> { self.extensions.shutdown().await }
    fn persist(&self,installed:&BTreeSet<String>)->HostResult<()> {
        let err=|e|crate::error::system("extension_install",e,Value::Null);
        let parent=self.state_path.parent().expect("profile path");
        std::fs::create_dir_all(parent).map_err(err)?;
        let temp=parent.join(format!("extensions-installed.{}.tmp",std::process::id()));
        let bytes=serde_json::to_vec(&json!({"version":1,"installed":installed})).expect("state JSON");
        let result=(||->std::io::Result<()>{
            let mut file=std::fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
            file.write_all(&bytes)?;file.sync_all()?;drop(file);
            std::fs::rename(&temp,&self.state_path)?;
            #[cfg(unix)] std::fs::File::open(parent)?.sync_all()?;
            Ok(())
        })();
        if result.is_err(){let _=std::fs::remove_file(&temp);}
        result.map_err(err)
    }
    async fn refresh_metadata(&self)->HostResult<Value>{
        let live=self.extensions.list_metadata(true).await?;
        let mut metadata=self.metadata.lock().await;
        for entry in live.as_array().expect("list array"){
            let id=entry["id"].as_str().expect("list id");
            let directory=self.config.root.join("plugins").join(self.extensions.directory(id)?);
            let mut item=entry.clone();
            // Metadata originates from the running app. Cache its own shipped
            // icon for the original catalog UI after the process stops.
            if let Ok(icon)=std::fs::read(directory.join("icon.svg")){
                if icon.len()<=256*1024{
                    item["icon"]=json!(format!("data:image/svg+xml;base64,{}",base64::engine::general_purpose::STANDARD.encode(icon)));
                }
            }
            if let Ok(text)=std::fs::read(directory.join("package.json")){
                if let Ok(package)=serde_json::from_slice::<Value>(&text){
                    for key in ["version","description"]{
                        if item.get(key).is_none(){
                            if let Some(s)=package[key].as_str(){item[key]=json!(s);}
                        }
                    }
                }
            }
            item["operations"]=json!(self.extensions.operation_names(id));
            metadata.insert(id.to_owned(),item);
        }
        Ok(live)
    }
    async fn catalog(&self)->HostResult<Value>{
        let live=self.refresh_metadata().await?;
        let installed=self.installed.lock().await;
        let metadata=self.metadata.lock().await;
        let rows=metadata.iter().map(|(id,entry)|{
            let mut row=entry.clone();
            row["installed"]=json!(installed.contains(id));
            if let Some(active)=live.as_array().and_then(|items|items.iter().find(|item|item["id"]==id.as_str())){
                row["icon"]=active["icon"].clone();
            }
            row
        }).collect::<Vec<_>>();
        Ok(json!(rows))
    }
    async fn set_installation(&self,id:&str,install:bool)->HostResult<()>{
        self.extensions.directory(id)?;
        let mut installed=self.installed.lock().await;
        let previous=installed.clone();
        let changed=if install {installed.insert(id.to_owned())} else {installed.remove(id)};
        if !changed{return Ok(());}
        let action=if install {self.extensions.start(id).await} else {
            if self.extensions.operation_names(id).contains(&"uninstall"){
                if let Err(e)=self.extensions.operation(json!({"id":id,"endpoint":"uninstall","input":{}})).await{
                    *installed=previous;return Err(e);
                }
            }
            self.extensions.stop(id).await
        };
        if let Err(e)=action{*installed=previous;return Err(e);}
        if let Err(e)=self.persist(&installed){
            *installed=previous;
            let rollback=if install{self.extensions.stop(id).await}else{self.extensions.start(id).await};
            return match rollback{Ok(())=>Err(e),Err(other)=>Err(crate::error::combined("extension_install","Installation persistence and rollback failed",vec![e,other]))};
        }
        Ok(())
    }
    async fn deploy_package(&self, id: &str, install: bool) -> HostResult<Value> {
        let _guard = self.deploy.lock().await;
        let dir = self.extensions.directory(id)?;
        packages::build_extension_package(&self.config, id, dir).await?;
        let mut result = json!({"extensionId":id,"built":true,"restarted":install});
        if install {
            self.extensions.stop(id).await?;
            self.extensions.start(id).await?;
            self.set_installation(id,true).await?;
            // Return data, never call back into the Workspace which requested
            // deploy. The consumer applies its own model catalog update.
            if matches!(id,"codex-gateway"|"antigravity") {
                result["providerModels"] = self.extensions.provider_models(id).await?;
            }
        }
        result["entries"] = self.extensions.list().await?;
        Ok(result)
    }
}
impl HostControlPort for ExtensionService {
    fn request(&self, _: Value) -> ControlFuture<'_> {
        Box::pin(async { Err(fault("extension_http","Workspace operation is not owned by the extension service",vec![])) })
    }
    fn extensions(&self) -> ControlFuture<'_> { Box::pin(self.extensions.list()) }
    fn open_extension(&self, input: Value) -> ControlFuture<'_> { Box::pin(self.extensions.open(input)) }
    fn close_extension(&self, input: Value) -> ControlFuture<'_> { Box::pin(self.extensions.close_page(input)) }
    fn extension_operation(&self, input: Value) -> ControlFuture<'_> { Box::pin(self.extensions.operation(input)) }
    fn extension_catalog(&self) -> ControlFuture<'_> {
        Box::pin(async move {let _guard=self.deploy.lock().await;self.catalog().await})
    }
    fn extension_installation(&self, input:Value, install:bool) -> ControlFuture<'_> {
        Box::pin(async move {
            let _guard=self.deploy.lock().await;
            let id=input["id"].as_str().ok_or_else(||fault("extension_install","Missing extension id",vec![]))?;
            if input.as_object().is_none_or(|o|o.len()!=1){return Err(fault("extension_install","Invalid installation request",vec![]));}
            // Capture metadata before uninstall makes its listener unavailable.
            self.refresh_metadata().await?;
            self.set_installation(id,install).await?;
            self.catalog().await
        })
    }
}
impl AgentControlPort for ExtensionService {
    fn invoke(&self, command: Value) -> ControlFuture<'_> {
        Box::pin(async move {
            match command["method"].as_str() {
                Some("list") => self.extensions.list().await,
                Some("deploy") => {
                    let id=command["extensionId"].as_str().ok_or_else(|| fault("extension_deploy","Missing extension id",vec![]))?;
                    let install=command["install"].as_bool().ok_or_else(|| fault("extension_deploy","Invalid deploy arguments",vec![]))?;
                    self.deploy_package(id,install).await
                }
                _ => Err(fault("extension_agent_control","Unsupported agent operation",vec![]))
            }
        })
    }
}
