use hh_chat_backend::dependencies::mcp_config as config;
use serde_json::{Value,json};
use std::{fs,path::{Path,PathBuf},collections::HashSet};
fn tree(path:&Path)->Value {
    let mut names:Vec<_>=fs::read_dir(path).unwrap().map(|e|e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    let mut out=Vec::new();
    for name in names {
        let p=path.join(&name);
        if p.is_dir(){out.push(json!({"name":name,"directory":tree(&p)}));}
        else {out.push(json!({"name":name,"bytes":fs::read(&p).unwrap()}));}
    }
    json!(out)
}
fn run(case:&Value)->Value {
    let id=case["id"].as_str().unwrap();
    let root=PathBuf::from("fixtures").join(id);
    if root.exists(){fs::remove_dir_all(&root).unwrap();}
    fs::create_dir_all(&root).unwrap();
    let path=if case["nested"]==true{root.join("nested").join("mcp.toml")}else{root.join("mcp.toml")};
    if case["directory"]==true{fs::create_dir(&path).unwrap();}
    if let Some(s)=case["initial"].as_str(){fs::write(&path,s.as_bytes()).unwrap();}
    let before=tree(&root);
    let result=match case["op"].as_str().unwrap(){
        "create"=>config::create_entry(&case["input"]).map(|v|serde_json::to_value(v).unwrap()),
        "read"=>config::read(&path).map(|v|serde_json::to_value(v).unwrap()),
        "write"|"items"=>{
            // serde conversion is only a typed input bridge. Unrepresentable inputs
            // are not passed to the candidate or recast as candidate errors.
            let doc:toml::Table=match serde_json::from_value::<toml::Table>(case["document"].clone()) {
                Ok(v)=>v,
                Err(e)=>return json!({"id":id,"not_run":format!("TOML input conversion: {e}"),"before":before,"after":tree(&root)}),
            };
            if case["op"]=="write"{config::write(&path,&doc).map(|_|Value::Null)}
            else {
                let connected:HashSet<String>=case["connected"].as_array().unwrap().iter().map(|x|x.as_str().unwrap().to_owned()).collect();
                config::catalog(&doc,&connected).map(|v|json!(v))
            }
        },
        _=>unreachable!()
    };
    let outcome=match result {Ok(v)=>json!({"value":v}),Err(e)=>json!({"error":e})};
    json!({"id":id,"outcome":outcome,"before":before,"after":tree(&root)})
}
fn main(){
    let cases:Vec<Value>=serde_json::from_str(&fs::read_to_string("cases.json").unwrap()).unwrap();
    for case in cases {println!("{}",run(&case));}
}

