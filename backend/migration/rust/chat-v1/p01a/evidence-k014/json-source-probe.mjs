// Author diagnostic; not independent G5 and not held-out.
const inputs = [
  '9007199254740993', '18446744073709551615', '-0', '1e400', '1e-400',
  '"\\ud800"', '"\\udc00"', '"\\ud83d\\ude00"', '{"\\ud800":1,"\\ufffd":2}',
  '{"2":1,"1":2,"x":3}', '{"x":1,"x":2}', '"18446744073709551615"',
  '{"$serde_json::private::Number":"7"}'
];
for (const input of inputs) {
  const result = await new Response('{"value":'+input+',"error":null}').json();
  const v = result.value;
  console.log(JSON.stringify({input, serialized: JSON.stringify(v),
    number: typeof v === "number" ? String(v) : null,
    negativeZero: Object.is(v, -0), safeInteger: Number.isSafeInteger(v),
    codeUnits: typeof v === "string" ? Array.from({length:v.length}, (_,i)=>v.charCodeAt(i)) : null,
    keys: v !== null && typeof v === "object" ? Object.keys(v) : null}));
}
