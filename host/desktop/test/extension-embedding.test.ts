import { expect,test } from "bun:test"
import { readFileSync } from "node:fs"
import { parseExtensionEmbedding } from "../src/extension_embedding.contract.js"
test("Desktop alone chooses embedding from the shipped policy and uses its fallback",()=>{
  const policy=parseExtensionEmbedding(readFileSync(new URL("../configs/extensions.toml",import.meta.url),"utf8"))
  expect(policy.kindOf("open-file")).toBe("webview")
  expect(policy.kindOf("browser")).toBe("webview")
  expect(policy.kindOf("github")).toBe("webcontentsview")
  expect(policy.kindOf("unknown-extension")).toBe("webcontentsview")
  const switched=parseExtensionEmbedding('default="webview"\n[extensions]\nopen-file="webcontentsview"')
  expect(switched.kindOf("open-file")).toBe("webcontentsview")
  expect(switched.kindOf("unknown")).toBe("webview")
})
test("Malformed, unknown modes and unexpected policy fields are rejected",()=>{
  for(const source of ["", 'default="iframe"', 'default="webview"\nunknown=true',
    'default="webview"\n[extensions]\nfoo="invalid"', 'default="webview"\nextensions=[]',
    'default="webview"\n[extensions]\n"../other"="webview"'])
    expect(()=>parseExtensionEmbedding(source)).toThrow()
})
