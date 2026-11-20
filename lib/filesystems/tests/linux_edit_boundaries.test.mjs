import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const ownerPath = 'src/platform/linux/fsystem/edit/edit.linux.support_public.cpp';

test('Linux edit owns transaction helpers and watcher lifetime in one bounded Public group', () => {
    const owner = read(ownerPath);
    assert.ok(owner.split('\n').length <= 1000, 'merged implementation stays within 1000 lines');
    for (const helper of ['fd_handle', 'source_file', 'temporary_file', 'edit_watcher'])
        assert.match(owner, new RegExp(`class ${helper}\\b`));
    assert.match(owner, /#include "edit\.linux\.support_public\.h"/);
    assert.match(owner, /#include "\.\.\/watcher\/linux_watcher\.h"/);
    assert.doesNotMatch(owner, /#include "(?:detail\/|\.\.\/watcher\/edit_watcher)/);
    assert.match(owner, /edit_watcher::~edit_watcher\(\) noexcept\s*\{\s*stop\(\);/);
    assert.match(owner, /watcher_common::watcher_files\(/);
    assert.match(owner, /watcher_common::request_watcher_stop\(state_\)/);
    for (const file of ['linux_edit.cpp', 'detail/source_stream.cpp', 'detail/temp_writer.cpp', 'detail/replace_transaction.cpp'])
        assert.equal(existsSync(new URL(`src/platform/linux/fsystem/edit/${file}`, root)), false);
});

test('Public edit and watcher directly select their Linux implementation owners', () => {
    assert.match(read('src/fsystem/edit/edit.public.cpp'), /edit\.linux\.support_public\.h/);
    const watcher = read('src/fsystem/watcher/watcher.public.cpp');
    assert.match(watcher, /linux::watcher_common::watcher_file\(path, timeout_f, nullptr\)/);
    assert.doesNotMatch(watcher, /public_watcher/);
    const cmake = read('CMakeLists.txt');
    assert.match(cmake, /src\/platform\/linux\/fsystem\/edit\/edit\.linux\.support_public\.cpp/);
    assert.doesNotMatch(cmake, /src\/platform\/linux\/fsystem\/(?:edit\/detail\/|watcher\/(?:edit_watcher|public_watcher))/);
});
