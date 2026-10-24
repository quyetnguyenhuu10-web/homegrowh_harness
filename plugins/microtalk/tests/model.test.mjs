import test from "node:test";
import assert from "node:assert/strict";
import { plugin } from "../src/index.mjs";
import { BUCKETS, CLASSES, PARAMETERS, intents,
  examples, features, probabilities, logits, emptyWeights, classify } from "../src/engine.mjs";

test("exactly 1,000,019 trainable weights for 47 intent classes",()=>{
  assert.equal(CLASSES,47);
  assert.equal(PARAMETERS,1_000_019);
  assert.equal(BUCKETS*CLASSES+CLASSES,PARAMETERS);
  assert.equal(emptyWeights().length,PARAMETERS);
});
test("authored intents and independent held-out utterances",()=>{
  assert.equal(intents.length,CLASSES);
  assert.equal(examples(false).length,CLASSES);
  assert.ok(examples(true).length>1500);
  assert.equal(new Set(intents.map(i=>i.id)).size,CLASSES);
  for(const intent of intents){
    assert.ok(intent.samples.length>=5);
    assert.ok(intent.answers.length>=1);
    assert.ok(!intent.samples.slice(0,-1).includes(intent.samples.at(-1)));
  }
});
test("byte/diacritic tolerant hashed features and valid probabilities",()=>{
  const a=features("Cảm ơn bạn!"),b=features("cam on ban");
  assert.ok(a.length>20);
  assert.ok(b.length>20);
  assert.ok(a.some(f=>b.includes(f)));
  const weights=emptyWeights();
  const prediction=classify(weights,"Chào bạn");
  assert.equal(prediction.intent,intents[0].id);
  const p=probabilities(logits(weights,a));
  assert.ok(Math.abs(p.reduce((x,y)=>x+y,0)-1)<1e-7);
});
test("Host-authorized model registration has correct namespace and endpoint",async()=>{
  const models=await plugin.invoke({api:13,input:{}});
  assert.equal(models.error,null);
  assert.equal(models.value[0].model_id,"microtalk/vi-1m");
  assert.equal(models.value[0].active_endpoint,"http://127.0.0.1:20139/v1/responses");
  const desc=await plugin.invoke({api:14,input:{}});
  assert.deepEqual(desc,{pluginId:"microtalk",entry:"panel.html"});
});
