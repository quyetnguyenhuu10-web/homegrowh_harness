import { test } from "node:test"
import assert from "node:assert/strict"
import { createFileChangeLedger, planInverseEdits, applyUndoResult } from "../dist/index.js"
const edit = (path, oldContent = "before\n", newContent = "after\n") => ({kind:"edit",path,oldContent,newContent})
const error = (operation, type) => value => {
 assert.deepEqual(Object.keys(value).sort(), ["causes","data","message","operation","source","type"])
 assert.equal(value.source,"file_change_ledger"); if(operation) assert.equal(value.operation,operation)
 if(type) assert.equal(value.type,type); return true
}
test("only confirmed operations count; replay is idempotent and order is explicit, not outcome arrival", () => {
 const ledger=createFileChangeLedger()
 ledger.register({id:"later",order:1,operations:[edit("same","two","three")]})
 ledger.register({id:"earlier",order:0,operations:[edit("same","one","two"),{kind:"write",path:"created",content:"a\r\nb\n"},edit("failed")]})
 assert.deepEqual(ledger.snapshot(),{files:[],edits:[]})
 ledger.settle("later",[true]); ledger.settle("earlier",[true,true,false])
 assert.equal(ledger.settle("earlier",[true,true,false]),false)
 const snapshot=ledger.snapshot()
 assert.deepEqual(snapshot.files,[{path:"same",edits:2,additions:2,deletions:2},{path:"created",edits:1,additions:2,deletions:0}])
 assert.deepEqual(snapshot.edits.map(e=>e.oldContent),["one","two"])
 assert.deepEqual(planInverseEdits(snapshot.edits).map(e=>[e.oldContent,e.newContent]),[["three","two"],["two","one"]])
 assert.equal(snapshot.edits.some(e=>e.path==="created"),false)
})
test("invalid batches/outcomes fail before mutation and contradictory identities cannot overwrite confirmations", () => {
 const ledger=createFileChangeLedger(); ledger.register({id:"one",order:0,operations:[edit("file")]})
 for(const outcomes of [[],[true,false],[undefined],[1]]) assert.throws(()=>ledger.settle("one",outcomes),error("settle"))
 assert.deepEqual(ledger.snapshot(),{files:[],edits:[]})
 ledger.settle("one",[true]); const before=ledger.snapshot()
 assert.throws(()=>ledger.settle("one",[false]),error("settle","state_error"))
 assert.throws(()=>ledger.register({id:"one",order:0,operations:[edit("other")]}),error("register","state_error"))
 assert.throws(()=>ledger.register({id:"two",order:0,operations:[]}),error("register","state_error"))
 assert.deepEqual(ledger.snapshot(),before)
})
test("ingress and snapshots are isolated and independent instances own independent ledgers", () => {
 const ledger=createFileChangeLedger(), another=createFileChangeLedger(), operation=edit("file")
 ledger.register({id:"one",order:0,operations:[operation]}); operation.path="tampered"
 const outcomes=[true]; ledger.settle("one",outcomes); outcomes[0]=false
 const snapshot=ledger.snapshot(); snapshot.edits[0].done=true; snapshot.files[0].additions=999
 assert.equal(ledger.snapshot().edits[0].done,false); assert.equal(ledger.snapshot().files[0].path,"file")
 assert.deepEqual(another.snapshot(),{files:[],edits:[]})
})
test("partial undo updates exactly the correlated index; failure retains unfinished state and original diagnostics", () => {
 const edits=[{path:"same",oldContent:"a",newContent:"b",done:false},{path:"same",oldContent:"b",newContent:"c",done:false}]
 const plan=planInverseEdits(edits)
 const original={source:"native",operation:"edit",type:"edit_rejected",message:"mismatch",data:[{code:5}],causes:[]}
 const failed={path:"same",ok:false,error:original}
 assert.deepEqual(applyUndoResult(edits,plan[0],failed),edits); assert.equal(failed.error,original)
 const next=applyUndoResult(edits,plan[0],{path:"same",ok:true,error:null})
 assert.deepEqual(next.map(e=>e.done),[false,true]); assert.deepEqual(edits.map(e=>e.done),[false,false])
 assert.deepEqual(planInverseEdits(next).map(e=>e.editIndex),[0])
 assert.throws(()=>applyUndoResult(edits,plan[0],{...failed,path:"wrong"}),e=>e.causes[0]===original)
 assert.throws(()=>applyUndoResult(next,plan[0],{path:"same",ok:true,error:null}),error("apply_undo","state_error"))
 for(const result of [{path:"wrong",ok:true,error:null},{path:"same",ok:true,error:original},{path:"same",ok:false,error:null}])
  assert.throws(()=>applyUndoResult(edits,plan[0],result),error("apply_undo"))
})
test("explicit inverse selection does not retry, guess write baselines or accept duplicate/completed indexes", () => {
 const edits=[0,1,2].map(index=>({path:String(index),oldContent:"",newContent:"x",done:index===1}))
 assert.deepEqual(planInverseEdits(edits,[0,2]).map(e=>e.editIndex),[2,0])
 assert.deepEqual(planInverseEdits(edits,[]),[])
 for(const selected of [[1],[0,0],[-1],[3],[0.5]]) assert.throws(()=>planInverseEdits(edits,selected),error("plan_inverse"))
})
test("all-rejected batches and empty/Unicode content preserve supplied-content counting semantics", () => {
 const ledger=createFileChangeLedger()
 ledger.register({id:"rejected",order:0,operations:[edit("no")]}); ledger.settle("rejected",[false])
 ledger.register({id:"unicode",order:1,operations:[edit("yes","","chào 🙂\r\n\n")]}); ledger.settle("unicode",[true])
 assert.deepEqual(ledger.snapshot().files,[{path:"yes",edits:1,additions:2,deletions:0}])
})
