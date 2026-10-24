import test from "node:test";
import assert from "node:assert/strict";
import { atlasFacts, atlasSplits, loadAtlas, evaluateAtlas,
  answerAtlas, isAtlasQuestion } from "../src/atlas.mjs";
import { respond, PARAMETERS, loadCheckpoint } from "../src/engine.mjs";
import { readFile } from "node:fs/promises";

test("planet knowledge is a separate 20-fact learning challenge",()=>{
  const sets=atlasSplits();
  assert.equal(atlasFacts.length,20);
  assert.equal(sets.train.length,640);
  assert.equal(sets.dev.length,20);
  assert.equal(sets.test.length,60);
  const corpus=new Set(sets.train.map(x=>x.question.toLowerCase()));
  for(const item of [...sets.dev,...sets.test])
    assert.ok(!corpus.has(item.question.toLowerCase()),"No validation/test question may leak into training");
  assert.equal(new Set(atlasFacts.map(f=>f.planet)).size,20);
  assert.equal(new Set(atlasFacts.map(f=>f.guardian)).size,20);
  assert.ok(isAtlasQuestion("Linh thú của hành tinh Naviro là gì?"));
  assert.equal(isAtlasQuestion("xin chào bạn"),false);
});
test("the trained 1M-weight copy generalizes to held-out question patterns",async t=>{
  const weights=await loadAtlas();
  if(!weights)return t.skip("Train knowledge task first: npm run train:atlas");
  assert.equal(weights.length,PARAMETERS);
  const heldout=evaluateAtlas(weights,atlasSplits().test);
  assert.ok(heldout.accuracy>=.8,`Knowledge heldout accuracy ${heldout.accuracy}`);
  const answer=await respond("Đi du lịch đến hành tinh Fenzai thì gặp linh thú nào?");
  assert.equal(answer.mode,"atlas_learned");
  assert.match(answer.text,/Fenzai.*Phượng hoàng băng/);
  const unknown=await answerAtlas("Hành tinh Chualu có linh thú nào?");
  assert.equal(unknown.mode,"atlas_uncertain");
  const chat=await respond("cảm ơn bạn");
  assert.ok(["neural_intent","uncertain"].includes(chat.mode));
});
