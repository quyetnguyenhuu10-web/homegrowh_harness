import {test} from 'node:test'
import assert from 'node:assert/strict'
import {validateComposerItems,choicesAt,initialSelection,selectOption,selectedItems,restoreModelSelection,searchModels} from '../dist/index.js'
const option=value=>({label:value,value})
const models=[{model_id:'a',name:'Ánh sáng',provider:'Alpha',description:'fast'},{model_id:'b',name:'Beta',provider:'Bravo'}]
const items=[{kind:'model',id:'model_id',label:'Model',models},{id:'reasoning_effort',label:'Reasoning',options:[],dependsOn:{id:'model_id',optionsByValue:{a:[option('low'),option('high')],b:[option('medium')]},selectedIndexByValue:{a:1}}}]
const error=e=>e.source==='composer_selection_core'&&e.type==='validation_error'&&Array.isArray(e.data)&&Array.isArray(e.causes)
test('initial selection and dependent defaults produce explicit selected values',()=>{
 validateComposerItems(items);assert.deepEqual(initialSelection(items),[0,1]);assert.deepEqual(selectedItems(items,[0,1]),{model_id:'a',reasoning_effort:'high'})
})
test('changing model resets dependent options without mutating previous selection',()=>{
 const original=initialSelection(items),next=selectOption(items,original,0,1);assert.deepEqual(original,[0,1]);assert.deepEqual(next,[1,0]);assert.deepEqual(selectedItems(items,next),{model_id:'b',reasoning_effort:'medium'})
})
test('resets transitive dependencies, preserving unrelated selection',()=>{
 const nested=[{id:'one',label:'One',options:[option('a'),option('b')]},{id:'two',label:'Two',options:[],dependsOn:{id:'one',optionsByValue:{a:[option('x'),option('y')],b:[option('z')]}}},{id:'three',label:'Three',options:[],dependsOn:{id:'two',optionsByValue:{x:[option('i')],y:[option('j'),option('k')],z:[option('l')]}}},{id:'other',label:'Other',options:[option('off'),option('on')]}]
 validateComposerItems(nested)
 assert.deepEqual(selectOption(nested,[0,1,1,1],0,1),[1,0,1,1], 'default retains existing direct-dependent reset policy')
 assert.deepEqual(selectOption(nested,[0,1,1,1],0,1,{cascade:'transitive'}),[1,0,0,1])
})
test('hidden dependent choices contribute no value',()=>{
 const hidden=[items[0],{...items[1],dependsOn:{...items[1].dependsOn,optionsByValue:{a:[option('low')]}}}]
 assert.deepEqual(choicesAt(hidden,1,[1,0]),[]);assert.deepEqual(selectedItems(hidden,[1,0]),{model_id:'b'})
})
test('empty catalog is an explicit caller validation policy, never a synthesized model',()=>{
 const empty=[{...items[0],models:[]}];assert.throws(()=>validateComposerItems(empty),error);validateComposerItems(empty,{allowEmptyModels:true});assert.deepEqual(initialSelection(empty),[0]);assert.deepEqual(selectedItems(empty,[0]),{})
})
test('reject duplicate IDs/models and invalid defaults in six-field errors',()=>{
 for(const invalid of [[items[0],items[0]],[{...items[0],models:[models[0],models[0]]}],[{...items[0],selectedIndex:3}],[{...items[0],selectedIndex:0.5}],[{id:'',label:'',options:[option('x')]}]])assert.throws(()=>validateComposerItems(invalid),error)
})
test('dependencies must point backward, not forward or to themselves',()=>{
 assert.throws(()=>validateComposerItems([items[1],items[0]]),error)
 assert.throws(()=>validateComposerItems([{id:'self',label:'Self',options:[],dependsOn:{id:'self',optionsByValue:{}}}]),error)
})
test('dependent option sets/defaults must be valid',()=>{
 for(const optionsByValue of [{a:[]},{a:[option('x')]}]) {
 const invalid=[items[0],{...items[1],dependsOn:{...items[1].dependsOn,optionsByValue,selectedIndexByValue:{a:2}}}];assert.throws(()=>validateComposerItems(invalid),error)
 }
})
test('context usage is validated but excluded from submitted selections',()=>{
 const context={kind:'context_window',usageBuffer:{value:()=>({used:null,limit:100})}};validateComposerItems([...items,context]);assert.equal(initialSelection([...items,context])[2],0)
 assert.deepEqual(selectedItems([...items,context],[0,1,0]),{model_id:'a',reasoning_effort:'high'})
 for(const usage of [{used:-1,limit:100},{used:null,limit:0},{used:NaN,limit:10}])assert.throws(()=>validateComposerItems([{...context,usageBuffer:{value:()=>usage}}]),error)
})
test('restore uses stable model/reasoning values, unresolved late catalog returns null',()=>{
 assert.deepEqual(restoreModelSelection(items,{model_id:'a',reasoning_effort:'low'}),[0,0]);assert.deepEqual(restoreModelSelection(items,{model_id:'b'}),[1,0]);assert.equal(restoreModelSelection(items,{model_id:'missing'}),null);assert.equal(restoreModelSelection(items,{model_id:'b',reasoning_effort:'high'}),null)
})
test('invalid item/choice indexes do not mutate selection or introduce fractional indexes',()=>{
 for(const [index,next] of [[-1,0],[100,0],[0,-1],[0,0.5],[0,10]])assert.deepEqual(selectOption(items,[0,1],index,next),[0,1])
 assert.deepEqual(choicesAt(items,-1,[]),[])
})
test('model choice cache follows immutable catalog array identity',()=>{
 assert.equal(choicesAt(items,0,[]),choicesAt(items,0,[]));assert.notEqual(choicesAt([{...items[0],models:[...models]}],0,[]),choicesAt(items,0,[]))
})
test('inherited dependent lookup is not an option; reserved item IDs are safe own keys',()=>{
 const polluted=[{id:'p',label:'P',options:[option('toString')]},{id:'c',label:'C',options:[],dependsOn:{id:'p',optionsByValue:{}}}]
 assert.deepEqual(choicesAt(polluted,1,[0,0]),[])
 const values=selectedItems([{id:'__proto__',label:'P',options:[option('safe')]}],[0]);assert.equal(Object.hasOwn(values,'__proto__'),true);assert.equal(values.__proto__,'safe');assert.equal(Object.getPrototypeOf(values),Object.prototype)
})
test('search normalizes accents, matches token/subsequence across fields and preserves identity/order',()=>{
 assert.deepEqual(searchModels(models,'anh sang alpha'),[models[0]]);assert.deepEqual(searchModels(models,'bt brv'),[models[1]]);assert.deepEqual(searchModels(models,'fast'),[models[0]]);assert.deepEqual(searchModels(models,'missing'),[])
 const all=searchModels(models,'  ');assert.deepEqual(all,models);assert.notEqual(all,models);assert.equal(all[0],models[0])
})
