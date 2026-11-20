import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const source = path => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("edit transaction owns its private watcher lifecycle and directly consumes the native watcher leaf", () => {
    const owner = source("platform/windows/fsystem/edit/edit.windows.support_public.cpp");
    assert.match(owner, /class edit_watcher\b/);
    assert.match(owner, /edit_watcher::~edit_watcher\(\)/);
    assert.match(owner, /watcher_common::watcher_files\(/);
    assert.match(owner, /watcher_common::request_watcher_stop\(/);
    assert.match(owner, /#include "\.\.\/watcher\/windows_watcher\.h"/);
    assert.doesNotMatch(owner, /#include "\.\.\/watcher\/edit_watcher\.h"/);
    for (const extension of ["h", "cpp"])
        assert.equal(existsSync(new URL(`../src/platform/windows/fsystem/watcher/edit_watcher.${extension}`, import.meta.url)), false);
    assert.doesNotMatch(source("platform/windows/fsystem/watcher/windows_watcher.h"), /fsystem\/watcher\/watcher\.h/);
});

test("streaming chunk matcher has an independent compiled leaf rather than runtime header implementation", () => {
    const header = source("fsystem/edit/edit_detail.h");
    const implementation = source("fsystem/edit/edit_detail.cpp");
    assert.match(implementation, /#include "edit_detail\.h"/);
    assert.match(implementation, /chunk_matcher::consume\(/);
    assert.match(implementation, /chunk_matcher::record\(/);
    assert.doesNotMatch(header, /fsystem\/edit\/edit\.h/);
    assert.doesNotMatch(header, /bool consume\([^)]*\)\s*\{/);
});
