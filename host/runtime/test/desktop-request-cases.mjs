// Differential oracle for the unchanged public TS request validator.
// No backend or plugin is started and no credentials are read.
import { isRequest } from "../../../package/desktop_protocol/dist/protocol.public.js"
const c="conversation-1",v="view-1",s="send-1",id="01234567-89ab-cdef-0123-456789abcdef"
const model={model_id:"fixture/model",name:"Fixture",active_endpoint:"https://example.invalid",credential_id:"fixture",provider_id:"fixture",protocol_id:"fixture",transport_id:"http_sse",context_limit:10000,compact_threshold:8000,include_thinking_in_history:false,reasoning_efforts:["low"],reasoning_effort:"low"}
const issue={source:"fixture",operation:"test",type:"protocol_error",message:"fixture",data:[],causes:[]}
const req=(method,extra={})=>({method,...extra})
const cases=[
  req("bootstrap"),req("bootstrap",{knownModelCatalogToken:id}),req("shutdown"),
  ...["repositories","query","create","list","authorize","title"].map(action=>req("vendor_conversation",{extensionId:"codex-gateway",action,...(["create","list"].includes(action)?{repositoryPath:"D:/repo"}:["authorize","title"].includes(action)?{conversationId:c}:{})})),
  req("get_ui_preferences"),req("set_ui_preferences",{preferences:{locale:"vi",showTodoList:true,showThinking:false,userBubbleColor:"#abcdef",webKeywordColor:"",maxRequestRetries:5,textAppearance:Object.fromEntries(["ai","user","tool","repository","conversation"].map(key=>[key,{fontFamily:"Arial",color:""}]))}}),
  req("models_reserve",{namespaces:[{extensionId:"fixture",prefixes:["fixture/"]}]}),req("models_refresh"),req("models_unregister",{extensionId:"fixture"}),req("models_register",{extensionId:"fixture",prefixes:["fixture/"],models:[model]}),
  ...["activity_snapshot","mcp_list","workspace_access_pending","extension_deploy_pending","terminal_unsandboxed_pending"].map(method=>req(method)),
  ...["workspace_access_decision","extension_deploy_decision","terminal_unsandboxed_decision"].map(method=>req(method,{conversationId:c,requestId:id,allow:true})),
  req("panel_context",{conversationId:c}),req("list_directory",{conversationId:c,path:"D:/repo"}),req("mcp_connect",{mcpId:"mcp-1",connected:true}),
  ...[{kind:"server_url",url:"https://example.invalid/mcp"},{kind:"tunnel",tunnelId:"fixture",endpointUrlTemplate:"https://example.invalid/{tunnel_id}/mcp"},{kind:"stdio",command:"fixture",args:["--stdio"],cwd:"D:/repo",env:{A:"B"}}].map(connection=>req("mcp_create",{server:{name:"fixture",description:"",authentication:"none",connection,protocolVersion:"2025-11-25"}})),
  req("create",{repositoryPath:"D:/repo",intentId:id,select:false}),req("remember_repository",{repositoryPath:"D:/repo",selectNewChat:false}),req("tool_dispatch_next"),
  req("tool_dispatch_started",{id,result:{value:true,error:null}}),req("tool_dispatch_started",{id,result:{value:null,error:issue}}),req("tool_dispatch_result",{id,result:{value:{tool_call:{},result_message:{}},error:null}}),req("tool_dispatch_event",{id,event:{package:"fixture",type:"event",level:"info",references:[{type:"id",value:id}],data:null}}),
  req("rename_conversation",{conversationId:c,title:"Tiếng Việt"}),...['delete_conversation','get_conversation_database_path','cancel','draft_queue_list','get_access','get_filesystem_mode','get_read_only_folders','get_host_loopback'].map(method=>req(method,{conversationId:c})),
  ...['pause','resume','undo_files','copy_session_raw'].map(method=>req(method,{conversationId:c,sendId:s})),req("terminal_finish_early",{conversationId:c,sendId:s,toolCallId:"call-1",terminalId:"term-1",message:"done"}),req("rate_session",{conversationId:c,sendId:s,rating:null}),
  req("confirm_draft",{conversationId:c,draftId:"draft",requestId:"😀"}),req("confirm_draft",{conversationId:c,draftId:"draft"}),req("remove_draft",{conversationId:c,draftId:"draft"}),req("edit_draft",{conversationId:c,draftId:"draft",text:"text"}),req("set_collapsed_repositories",{paths:["D:/repo"]}),req("set_access",{conversationId:c,access:"local"}),
  req("set_permission",{conversationId:c,field:"access",value:"local"}),req("set_permission",{conversationId:c,field:"filesystem_mode",value:"workspace_rw_auto"}),req("set_permission",{conversationId:c,field:"host_loopback",value:false}),req("set_filesystem_mode",{conversationId:c,mode:"workspace_rw_ask"}),req("set_host_loopback",{conversationId:c,enabled:true}),req("set_read_only_folders",{conversationId:c,paths:["D:/repo/file"]}),
  req("queue_draft",{input:{id,conversationId:c,text:"draft"}}),req("send",{input:{type:"send",id,conversationId:c,text:"",images:[{id:"a".repeat(64),mime:"image/png",size:32,kind:"image"}],mcpMentions:[{serverId:"mcp",name:"fixture"}],items:{model_id:"fixture/model",reasoning_effort:"low"}}}),req("composer_snapshot",{conversationId:c,viewId:v,items:{model_id:"fixture/model"}}),
  req("open",{conversationId:c,viewId:v,secondary:true}),req("resync",{conversationId:c,viewId:v}),req("release_view",{conversationId:c,viewId:v}),req("page",{conversationId:c,viewId:v,page:{type:"page",requestId:1,direction:"older"}}),
]
const invalid=[null,{},[],0,"",req("not_a_method"),req("confirm_draft",{conversationId:c,draftId:"draft",requestId:"\u0000"}),req("confirm_draft",{conversationId:c,draftId:"draft",requestId:"😀".repeat(65)}),req("page",{conversationId:c,viewId:v,page:{type:"page",requestId:9007199254740992,direction:"older"}})]
// Exercise optional/required fields, strict types, nested schema and exact
// field-set semantics by mutating one key at a time, including deletion.
const output=[]
function add(request){output.push({request,valid:isRequest(request)})}
for(const request of cases){
  if(!isRequest(request)) throw Error(`Invalid positive fixture: ${request.method}`)
  add(request)
  function visit(value,path=[]){
    if(value===null||typeof value!=="object"||path.length>5)return
    for(const key of Object.keys(value)){
      if(path.length===0&&key==="method")continue
      for(const replacement of [undefined,null,false,0,"",[],{},"x"]){
        const mutated=structuredClone(request);let target=mutated
        for(const part of path)target=target[part]
        if(replacement===undefined){if(Array.isArray(target))continue;delete target[key]}
        else target[key]=replacement
        add(mutated)
      }
      visit(value[key],[...path,key])
    }
  }
  visit(request)
  add({...request,unexpected:true})
}
for(const request of invalid)add(request)
console.log(JSON.stringify(output))
