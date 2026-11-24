import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,readdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {installOwners,builtBeforeConsumers} from '../../chat-workspace/install.mjs'
const root=fileURLToPath(new URL('../../../',import.meta.url))
const text=p=>readFileSync(resolve(root,p),'utf8'),json=p=>JSON.parse(text(p))
for(const name of ['chat-presentation-core','composer-selection-core']) {
 test(name+' owns independent artifacts, zero production dependencies and pre-consumer build',()=>{
  const owner='package/'+name,m=json(owner+'/package.json'),config=json(owner+'/tsconfig.json')
  assert.equal(m.name,'@hh/'+name);assert.deepEqual(m.dependencies??{},{});assert.deepEqual(m.peerDependencies??{},{})
  assert.deepEqual(config.compilerOptions.lib,['ES2022']);assert.deepEqual(config.compilerOptions.types,[])
  assert.ok(m.scripts.build&&m.scripts.test&&m.scripts.typecheck&&m.scripts['check:source'])
  for(const hook of ['install','prepare','postinstall','preinstall'])assert.equal(m.scripts[hook],undefined)
  const entries=name==='chat-presentation-core'?['buffers','activity','image','retry']:['selection','search']
  assert.deepEqual(Object.keys(m.exports),['.',...entries.map(entry=>'./'+entry)])
  assert.deepEqual(m.exports['.'],{types:'./dist/index.d.ts',import:'./dist/index.js'})
  for(const entry of entries)assert.deepEqual(m.exports['./'+entry],{
   types:`./dist/${entry}.public.d.ts`,import:`./dist/${entry}.public.js`,
  })
  assert.ok(builtBeforeConsumers.has(owner))
  for(const consumer of ['package/chat-workspace','plugins/chat-workspace']) {
   assert.ok(installOwners.indexOf(owner)<installOwners.indexOf(consumer))
   assert.equal(json(consumer+'/package.json').dependencies[m.name],'file:'+(consumer.startsWith('package/')?'../':'../../package/')+name)
  }
  assert.equal(json('plugins/chat-workspace/cli/tui/package.json').dependencies[m.name],'file:../../../../package/'+name)
  assert.match(text(owner+'/tests/artifact.test.mjs'),/--offline/)
  assert.match(text(owner+'/tests/artifact.test.mjs'),/ERR_ACCESS_DENIED/)
 })
}
test('React is a port consumer, not dependent on another SDK or duplicated headless implementation',()=>{
 const m=json('package/chat-ui-react/package.json')
 assert.equal(m.version,'0.4.0');assert.ok(Object.keys(m.dependencies).every(k=>!k.startsWith('@hh/')))
 for(const entry of ['./buffers','./composer-state','./retry-handle','./image-generation','./image-handle'])assert.equal(m.exports[entry],undefined)
 const composer=text('package/chat-ui-react/src/presentation/chat_container/composer.public.tsx')
 const contract=text('package/chat-ui-react/src/presentation/chat_container/types.contract.ts')
 assert.match(contract,/selectionCore: ChatContainerOptions\["selectionCore"\]/)
 assert.match(contract,/selectionCore: ComposerSelectionOperations</)
 assert.match(composer,/: ChatComposerProps/);assert.match(composer,/\} = selectionCore/)
 assert.match(composer,/Only three permission composer items/)
 const container=text('package/chat-ui-react/src/presentation/chat_container/container.public.tsx')
 assert.match(container,/<ChatComposer selectionCore=\{options.selectionCore\}/)
 const port=text('package/chat-ui-react/src/presentation/chat_container/selection_port.ts')
 assert.match(port,/searchModels/);assert.doesNotMatch(port,/@hh\//)
 const files=readdirSync(resolve(root,'package/chat-ui-react/src/presentation/chat_container'))
 assert.ok(!files.includes('buffers.ts'));assert.ok(!files.includes('composer_state.ts'))
})
test('application composes explicit Desktop/TUI policies, backend never imports a React handle',()=>{
 const desktop=text('package/chat-workspace/src/ui/presentation.public.ts')
 assert.match(desktop,/@hh\/chat-presentation-core/);assert.match(desktop,/@hh\/composer-selection-core/)
 assert.match(desktop,/allowEmptyModels: true/)
 const tui=text('plugins/chat-workspace/cli/tui/src/chat_container/buffers.public.ts')
 assert.match(tui,/configureRenderBuffer\(createBuffer,initial\)/)
 assert.match(text('plugins/chat-workspace/cli/tui/src/chat_container/buffers.ts'),/createCoreBuffer\(initial, \{ reconcile: false, snapshot: "live" \}\)/)
 assert.match(text('plugins/chat-workspace/cli/tui/src/chat_container/composer.public.tsx'),/validateComposerItems\(options.composerItems \?\? \[\], \{ allowEmptyModels: false \}\)/)
 const chatPresentation=text('package/chat-workspace/src/ui/presentation.public.ts')
 const chatProjection=text('package/chat-workspace/src/backend/display_projection.public.ts')
 const chatService=text('plugins/chat-workspace/scripts/workspace-backend-service.mjs')
 assert.match(chatPresentation,/from "@hh\/chat-presentation-core\/image"/)
 assert.match(chatPresentation,/createImageGenerationHandle/)
 assert.match(chatPresentation,/attachImageHandle\(/)
 assert.match(chatProjection,/retryAttemptFailureRow\(/)
 assert.match(chatService,/createWorkspacePresentationOwner/)
 assert.match(text('package/chat-workspace/src/backend/file_changes_owner.public.ts'),/createFileChangeRecorder/)
 assert.match(text('plugins/chat-workspace/scripts/workspace-endpoint-cli.mjs'),/createChatConversationViews\(/)
 for(const source of ['session-backend/Cargo.toml','session-backend/src/lib.rs'])
  assert.doesNotMatch(text(source),/chat[-_]ui[-_]react|chat[-_]presentation[-_]core|conversation_views|createChatConversationViews/)
 assert.doesNotMatch(chatService,/@hh\/chat-ui-react\/(?:retry-handle|image-generation)/)
 const sources=['retry.public.ts','image.public.ts','activity.public.ts'].map(p=>text('package/chat-presentation-core/src/'+p)).join('\n')
 assert.doesNotMatch(sources,/Date\.now|setTimeout|setInterval|fetch\(/)
})
