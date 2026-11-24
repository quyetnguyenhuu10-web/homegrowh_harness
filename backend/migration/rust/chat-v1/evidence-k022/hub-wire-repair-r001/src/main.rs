use hh_chat_backend::dependencies::{message_hub_wire::*,error_contract::WireHhError};
use std::{collections::BTreeMap,fs};
fn hex(b:&[u8])->String{b.iter().map(|x|format!("{x:02x}")).collect()}
fn raw(s:&str)->Vec<u8>{if let Some(n)=s.strip_prefix("zero:"){return vec![0;n.parse().unwrap()]}(0..s.len()).step_by(2).map(|i|u8::from_str_radix(&s[i..i+2],16).unwrap()).collect()}
fn print_result(id:&str,r:Result<Vec<u8>,WireHhError>){match r{Ok(b)=>println!("{id}\tOK\t{}",hex(&b)),Err(e)=>println!("{id}\tERR\t{}\t{}\t{}\t{}\t{}\t{}",e.source.as_str().unwrap(),e.operation.as_str().unwrap(),e.kind.as_str().unwrap(),e.message.as_str().unwrap(),e.data.len(),e.causes.len())}}
fn basic()->HubError{HubError{source:b"s".to_vec(),operation:b"o".to_vec(),kind:b"t".to_vec(),message:b"m".to_vec(),data:vec![],causes:vec![]}}
fn make(id:&str)->HubFrame{
    use HubValue::*;
    let mut f=HubFrame::command(Operation::None,0);
    match id{
        "encode_empty"=>{},
        "encode_nested"=>{f.kind=FrameKind::Result;f.operation=Operation::Send;f.request_id=u64::MAX;f.ok=false;f.address=vec![0,255];f.handle=b"h".to_vec();f.reply_address=b"r".to_vec();f.message_id=b"m".to_vec();f.status=b"failed".to_vec();f.payload=vec![0,255,128];f.timeout_ms=i64::MIN;f.workers=u32::MAX;
        let mut e=basic();e.source=vec![255];e.data=vec![Null,Boolean(true),Boolean(false),Integer(i64::MIN),Integer(i64::MAX),FloatBits(0x7ff8000000000011),FloatBits(0x8000000000000000),Text(vec![0,255]),Blob(vec![0,255]),Array(vec![Null,Boolean(true)]),Object(BTreeMap::from([(b"z".to_vec(),Boolean(false)),(b"a".to_vec(),Integer(-9))]))];e.causes=vec![basic()];f.error=Some(e);},
        "encode_text_limit"=>f.address=vec![b'x';MAX_FRAME_BYTES+1],
        "encode_payload_limit"=>f.payload=vec![0;MAX_FRAME_BYTES+1],
        "encode_aggregate_limit"=>f.payload=vec![0;MAX_FRAME_BYTES],
        _=>{let mut e=basic();match id{
            "encode_array_limit"=>e.data=vec![Array(vec![Null;4097])],
            "encode_object_limit"=>e.data=vec![Object((0..4097).map(|n|(n.to_string().into_bytes(),Null)).collect())],
            "encode_diagnostic_limit"=>e.data=vec![Null;4097],
            "encode_cause_count_limit"=>e.causes=vec![basic();4097],
            _ if id.starts_with("encode_depth_value")=>{let mut v=Null;for _ in 0..id[18..].parse::<usize>().unwrap(){v=Array(vec![v]);}e.data=vec![v];},
            _ if id.starts_with("encode_depth_cause")=>{for _ in 0..id[18..].parse::<usize>().unwrap(){let mut p=basic();p.causes=vec![e];e=p;}},
            _=>panic!("unknown case"),
        }f.error=Some(e);}
    } f
}
fn main(){
    let args:Vec<_>=std::env::args().collect();
    for line in fs::read_to_string(&args[1]).unwrap().lines(){let (id,s)=line.split_once('\t').unwrap();print_result(id,decode_body(&raw(s)).and_then(|f|encode_body(&f)));}
    for id in fs::read_to_string(&args[2]).unwrap().lines(){print_result(id,encode_body(&make(id)));}
}
