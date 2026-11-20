import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { displayErrorMessage } from '../dist/presentation/display_error.shared_leaf.js';
import { displayErrorMessage as legacy } from '../dist/presentation/presentation_contract.js';
import { displayErrorMessage as types } from '../dist/presentation/chat_container/types.public.js';
import { getCodeLanguageLabel, resolveShikiLanguage, resolveCodeLanguageId } from '../dist/presentation/chat_container/md_ai_header.js';

test('completed declaration contract retains exact legacy types and icon keys', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)), '-p', fileURLToPath(new URL('./tsconfig.complete-types.json', import.meta.url))], { encoding: 'utf8', timeout: 60000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
test('readable error primitive retains published Public contract identity and never alters the cause', () => {
  assert.equal(displayErrorMessage, legacy);
  assert.equal(displayErrorMessage, types);
  const cause = { message: 'native failure', data: [{ code: 5 }], causes: [{ message: 'original' }] };
  const before = structuredClone(cause);
  assert.equal(displayErrorMessage(cause), 'native failure');
  assert.deepEqual(cause, before);
  assert.equal(displayErrorMessage('raw message'), 'raw message');
  for (const value of [null, undefined, 42, {}, { message: 1 }]) assert.equal(displayErrorMessage(value), 'Thrown value');
});
test('single-owner language vocabulary preserves normalization, aliases and labels', () => {
  for (const [input, id, label] of [[' language-"C++" ', 'cpp', 'C++'], ['ps1', 'powershell', 'PowerShell'], ['YML', 'yaml', 'YAML'], ['txt', 'text', 'Plain Text'], ['my-http-lang', 'my-http-lang', 'My HTTP Lang']]) {
    assert.equal(resolveCodeLanguageId(input), id);
    assert.equal(getCodeLanguageLabel(input), label);
  }
  assert.equal(resolveCodeLanguageId(null), null);
  assert.equal(resolveShikiLanguage('plaintext'), 'text');
  assert.equal(resolveShikiLanguage(null), 'text');
  assert.equal(getCodeLanguageLabel(null), 'CODE');
});
