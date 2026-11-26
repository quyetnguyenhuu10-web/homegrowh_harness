import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const read = name => readFileSync(new URL('../../../' + name, import.meta.url), 'utf8')

test('root CMake workflows consolidate intermediates beneath build without changing deployment', () => {
  const presets = JSON.parse(read('CMakePresets.json')).configurePresets
  assert.equal(presets.find(p => p.name === 'release').binaryDir, '${sourceDir}/build/vs2022')
  assert.equal(presets.find(p => p.name === 'checkout').binaryDir, '${sourceDir}/build/checkout-vs2022')
  for (const name of ['release', 'checkout']) {
    assert.equal(presets.find(p => p.name === name).generator, 'Visual Studio 17 2022')
    assert.equal(presets.find(p => p.name === name).architecture, 'x64')
  }
  assert.equal(presets.find(p => p.name === 'lint-analysis').binaryDir, '${sourceDir}/build/lint')
  assert.ok(read('CMakeLists.txt').includes('set(HH_STANDALONE_DEBUG_DIR "${HH_REPOSITORY_ROOT}/build/Debug")'))
  assert.ok(read('cmake/dependencies.cmake').includes('${HH_REPOSITORY_ROOT}/executable'))
})

test('checkout, Job Owner and release consumers use the consolidated root outputs', () => {
  assert.ok(read('scripts/native-bootstrap.mjs').includes('join(root, "build", "checkout-vs2022")'))
  assert.ok(read('scripts/native-bootstrap.mjs').includes('join(root, "build", "Debug", "job_owner.exe")'))
  assert.ok(read('host/desktop/src/desktop_host.job_owner.support_public.ts').includes('"build/Debug/job_owner.exe"'))
  assert.ok(read('scripts/release/stage.mjs').includes('resolve(sourceRoot, "build/release-dist", name)'))
  assert.ok(read('scripts/release/prune-browser-chunks.mjs').includes('"../../build/release-dist"'))
})
