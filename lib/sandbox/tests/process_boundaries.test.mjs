import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = name => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

test("Windows launch and IO leaves include their own headers, not the mixed process umbrella", () => {
    for (const name of ["process_launch", "process_io"]) {
        const body = source(`windows/process/${name}.cpp`);
        assert.match(body, new RegExp(`#include "${name}\\.h"`));
        assert.doesNotMatch(body, /#include "process_internal\.h"/);
        const header = source(`windows/process/${name}.h`);
        assert.doesNotMatch(header, /#include "(?:appcontainer|process_config|process_internal)\.h"/);
    }
    const launch = source("windows/process/process_launch.cpp");
    assert.doesNotMatch(launch, /appcontainer_security|security\.apply/);
});

test("both Windows Public owners explicitly apply security before inherited handles", () => {
    for (const file of ["process.windows.support_public.cpp", "detached.windows.support_public.cpp"]) {
        const body = source(`windows/process/${file}`);
        const allocate = body.indexOf("create_attribute_list()");
        const security = body.indexOf("security.apply(");
        const inherited = body.indexOf("inherit_handles(");
        const launch = body.indexOf("CreateProcessW(");
        assert.ok(allocate >= 0 && security > allocate && inherited > security && launch > inherited, file);
        assert.match(body.slice(security, inherited), /\.error/);
        assert.match(body.slice(inherited, launch), /\.error/);
    }
});
