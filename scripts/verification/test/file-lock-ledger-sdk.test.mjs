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
  assert.ok(installOwners.indexOf(owner)<installOwners.indexOf('plugins/chat-workspace/cli/runtime'))
 }
})
test('Chat owns repository native file lock; Root remains a flat conversation catalog',()=>{
 const flatCatalog=read('session-backend/src/storage/catalog.rs')
 const rootRuntime=read('session-backend/src/lib.rs')
 for(const rootSource of [rootRuntime,flatCatalog,read('session-backend/Cargo.toml')]){
  assert.doesNotMatch(rootSource,/native[-_]file[-_]lock|createNativeFileLockClient|isFileLockContention|localLeases|readLockedFile/)
 }
 const chatRepository=read("workspace-backend/src/repository/repository_store.rs")
 const chatPermissions=read("workspace-backend/src/repository/repository_permission_owner.rs")
 assert.match(chatRepository,/read_locked_file/)
 assert.match(chatPermissions,/native_file_lock::NativeFileLock/)
 assert.match(chatPermissions,/pub async fn acquire_access/)
 assert.match(chatPermissions,/pub async fn read_locked_file/)
 const cliHost=read('plugins/chat-workspace/cli/runtime/src/package/host_chat.public.ts')
 assert.match(cliHost,/from "@hh\/native-file-lock"/)
 assert.doesNotMatch(cliHost,/createInterface|child\.stdin|function send\(/)
 const cli=read('plugins/chat-workspace/cli/runtime/src/package/session-access-lease.ts')
 assert.match(cli,/deadline/);assert.match(cli,/lockPort\.isContention\(cause\)/)
 assert.match(cli,/lockPort\.open\(repoJsonPath\)/)
 assert.doesNotMatch(cli,/from ["']@hh\/native-file-lock["']/)
 assert.match(cliHost,/createNativeFileLockClient\(/)
 assert.match(cliHost,/isContention: isFileLockContention/)
 for(const owner of ['plugins/chat-workspace/cli/runtime'])
  assert.ok(JSON.parse(read(owner+'/package.json')).dependencies['@hh/native-file-lock'])
})
test('File changes adapter composes one ledger and keeps native decoding, permissions, persistence and completion authority',()=>{
 const adapter=read("workspace-backend/src/repository/file_changes_owner.rs")
 const implementation=read("workspace-backend/src/repository/file_undo.rs")
 assert.match(adapter,/recorders: HashMap<FileChangesIdentity, Recorder>/)
 for(const operation of ["pub fn observe", "pub fn finish", "pub fn undo", "manifest.save", "file_undo::undo_file_changes"])assert.ok(adapter.includes(operation),operation)
 for(const operation of ["execute_native", "confirm_file_undo", "pub(super) fn undo_file_changes"])assert.ok(implementation.includes(operation),operation)
 assert.match(adapter,/row.json/)
 const backend=read('session-backend/src/lib.rs')
 assert.doesNotMatch(backend,/file_change_ledger|file_undo_owner|createChatFileChangesOwner|createFileUndoOwner/)
})
