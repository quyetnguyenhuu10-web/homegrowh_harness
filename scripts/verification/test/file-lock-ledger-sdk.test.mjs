import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {installOwners,builtBeforeConsumers} from '../../chat-workspace/install.mjs'
const root=fileURLToPath(new URL('../../../',import.meta.url))
const read=file=>readFileSync(resolve(root,file),'utf8')
test('File Lock and Ledger packages own standard lifecycles and build before packed application consumers',()=>{
 for(const name of ['native-file-lock','file-change-ledger']){
  const owner='package/'+name,manifest=JSON.parse(read(owner+'/package.json'))
  assert.deepEqual(manifest.dependencies??{},{});assert.deepEqual(manifest.peerDependencies??{},{})
  assert.ok(manifest.scripts.build&&manifest.scripts.typecheck&&manifest.scripts.test)
  assert.ok(manifest.devDependencies.typescript)
  for(const hook of ['preinstall','install','postinstall','prepare'])assert.equal(manifest.scripts[hook],undefined)
  assert.deepEqual(Object.keys(manifest.exports),['.'])
  assert.ok(builtBeforeConsumers.has(owner))
  for(const consumer of ['package/chat-workspace','plugins/chat-workspace'])assert.ok(installOwners.indexOf(owner)<installOwners.indexOf(consumer))
 }
})
test('Chat owns repository native file lock; Root remains a flat conversation catalog',()=>{
 const flatCatalog=read('session-backend/src/storage/catalog.rs')
 const rootRuntime=read('session-backend/src/lib.rs')
 for(const rootSource of [rootRuntime,flatCatalog,read('session-backend/Cargo.toml')]){
  assert.doesNotMatch(rootSource,/native[-_]file[-_]lock|createNativeFileLockClient|isFileLockContention|localLeases|readLockedFile/)
 }
 const chatRepository=read('package/chat-workspace/src/backend/repository.public.ts')
 const chatPermissions=read('package/chat-workspace/src/backend/repository.permissions.ts')
 assert.match(chatRepository,/from "@hh\/native-file-lock"/)
 assert.match(chatRepository,/createWorkspacePermissionOwner\(/)
 assert.match(chatPermissions,/localLeases/)
 assert.match(chatPermissions,/readLockedFile/)
 assert.match(chatPermissions,/acquireAccess/)
 const cliHost=read('plugins/chat-workspace/cli/runtime/src/package/host_chat.public.ts')
 assert.match(cliHost,/from "@hh\/native-file-lock"/)
 assert.doesNotMatch(cliHost,/createInterface|child\.stdin|function send\(/)
 const cli=read('plugins/chat-workspace/cli/runtime/src/package/session-access-lease.ts')
 assert.match(cli,/deadline/);assert.match(cli,/lockPort\.isContention\(cause\)/)
 assert.match(cli,/lockPort\.open\(repoJsonPath\)/)
 assert.doesNotMatch(cli,/from ["']@hh\/native-file-lock["']/)
 assert.match(cliHost,/createNativeFileLockClient\(/)
 assert.match(cliHost,/isContention: isFileLockContention/)
 for(const owner of ['package/chat-workspace','plugins/chat-workspace','plugins/chat-workspace/cli/runtime'])
  assert.ok(JSON.parse(read(owner+'/package.json')).dependencies['@hh/native-file-lock'])
})
test('File changes adapter composes one ledger and keeps native decoding, permissions, persistence and completion authority',()=>{
 const adapter=read('package/chat-workspace/src/backend/file_changes_owner.public.ts')
 assert.match(adapter,/from "@hh\/file-change-ledger"/)
 for(const api of ['createFileChangeLedger','planInverseEdits','applyUndoResult'])assert.ok(adapter.includes(api))
 assert.doesNotMatch(adapter,/const applied = new Map|const grouped = new Map|function lines\(|const contentLines/)
 assert.match(adapter,/createFileUndoOwner\(\{ createFileChangeLedger, planInverseEdits, applyUndoResult/)
 const implementation=read('package/chat-workspace/src/backend/file_undo.shared_leaf.ts')
 assert.doesNotMatch(implementation,/from ["']@hh\/file-change-ledger["']/)
 for(const owner of ['executeNative','partialNativeResults','realpath','confirmFileUndo','await save'])assert.ok(implementation.includes(owner),owner)
 assert.doesNotMatch(implementation,/const applied = new Map|const grouped = new Map|function lines\(|const contentLines/)
 const chat=read('plugins/chat-workspace/scripts/workspace-backend-service.mjs')
 assert.match(chat,/fileChanges = createChatFileChangesOwner\(/)
 assert.match(adapter,/await saveRow\(id, row\)/)
 const backend=read('session-backend/src/lib.rs')
 assert.doesNotMatch(backend,/file_change_ledger|file_undo_owner|createChatFileChangesOwner|createFileUndoOwner/)
})
