import test from "node:test";
import assert from "node:assert/strict";
import { extractText, buildResponse, stream } from "../src/index.mjs";
import { respond } from "../src/engine.mjs";

test("Responses API accepts plain string and latest user input array",()=>{
  assert.equal(extractText("xin chào"),"xin chào");
  assert.equal(extractText([{role:"user",content:[{type:"input_text",text:"lời đầu"}]},
    {role:"assistant",content:[{type:"output_text",text:"trả lời"}]},
    {role:"user",content:[{type:"input_text",text:"lời sau"}]}]),"lời sau");
  assert.equal(extractText([]),"");
});
test("Responses API emits complete valid SSE frames and metadata",()=>{
  const prompt="xin chào",text="Chào bạn!";
  const answer=buildResponse(prompt,text);
  assert.equal(answer.status,"completed");
  assert.equal(answer.output[0].content[0].text,text);
  const sink={headers:null,data:"",destroyed:false,
    writeHead(status,headers){this.status=status;this.headers=headers;},
    write(part){this.data+=part;return true;},
    end(part=""){this.data+=part;this.closed=true;}};
  stream(sink,answer);
  assert.equal(sink.status,200);
  assert.match(sink.headers["Content-Type"],/text\/event-stream/);
  assert.equal(sink.closed,true);
  const frames=sink.data.split("\n\n").filter(Boolean)
    .filter(s=>s.startsWith("event: ")).map(section=>{
      const [heading,payload]=section.split("\n");
      return {name:heading.slice(7),value:JSON.parse(payload.slice(6))};
    });
  assert.equal(frames.at(0).name,"response.created");
  assert.equal(frames.at(-1).name,"response.completed");
  assert.equal(frames.filter(x=>x.name==="response.completed").length,1);
  assert.deepEqual(frames.filter(x=>x.name==="response.output_text.delta").map(x=>x.value.delta).join(""),text);
  assert.deepEqual(frames.at(-1).value.response.output,answer.output);
  assert.ok(sink.data.endsWith("data: [DONE]\n\n"));
});
test("CPU inference can consume saved checkpoint and answer basic phrase",async()=>{
  const answer=await respond("cảm ơn bạn");
  assert.ok(answer.text.length>0);
  assert.ok(["neural_intent","uncertain"].includes(answer.mode));
});
