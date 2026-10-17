#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "native_launch_fixture.h"
#include <Windows.h>
#include <Sddl.h>
#include <Aclapi.h>
#include <winioctl.h>
#include <cstring>
#include <array>
#include <fstream>
#include <functional>
#include <iostream>

namespace
{
    namespace fs = std::filesystem;
    using namespace account_sandbox::detail;
    void check(bool condition, const char* message)
    { if (!condition) invalid(message); }
    void save(const fs::path& path, const char* value)
    { std::ofstream file(path, std::ios::binary); file << value; check(bool(file), "seed fixture"); }
    std::string load(const fs::path& path)
    { std::ifstream file(path, std::ios::binary); return {std::istreambuf_iterator<char>(file), {}}; }
    void seed(const fs::path& root)
    {
        fs::create_directory(root);
        for (const auto* name : {L"overwrite", L"append", L"delete", L"rename", L"replace", L"close", L"metadata", L"link"})
            save(root / name, "UNCHANGED");
        fs::create_directory(root / L"remove_directory");
    }
    void make_world_writable(const fs::path& root)
    {
        PSECURITY_DESCRIPTOR raw = nullptr;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"D:P(A;OICI;FA;;;WD)S:(ML;OICI;NW;;;LW)", SDDL_REVISION_1, &raw, nullptr))
            fail("ConvertStringSecurityDescriptorToSecurityDescriptorW(fixture)");
        local_alloc descriptor{raw};
        if (!SetFileSecurityW(root.c_str(), DACL_SECURITY_INFORMATION |
            PROTECTED_DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION, raw))
            fail("SetFileSecurityW(world-writable fixture)", root);
    }
    void junction(const fs::path& link, const fs::path& target)
    {
        if (!CreateDirectoryW(link.c_str(), nullptr)) fail("CreateDirectoryW(junction fixture)", link);
        handle directory(CreateFileW(link.c_str(), GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
        if (!directory) fail("CreateFileW(junction fixture)", link);
        const auto substitute = L"\\??\\" + target.native();
        const auto print = target.native();
        const auto names = substitute + L'\0' + print + L'\0';
        std::vector<std::byte> buffer(16 + names.size() * sizeof(wchar_t));
        const DWORD tag = IO_REPARSE_TAG_MOUNT_POINT;
        std::memcpy(buffer.data(), &tag, sizeof(tag));
        const auto word = [&](std::size_t offset, std::size_t value) {
            const auto field_value = static_cast<WORD>(value); std::memcpy(buffer.data() + offset, &field_value, sizeof(field_value));
        };
        word(4, buffer.size() - 8);
        word(8, 0); word(10, substitute.size() * sizeof(wchar_t));
        word(12, (substitute.size() + 1) * sizeof(wchar_t)); word(14, print.size() * sizeof(wchar_t));
        std::memcpy(buffer.data() + 16, names.data(), names.size() * sizeof(wchar_t));
        DWORD returned = 0;
        if (!DeviceIoControl(directory.get(), FSCTL_SET_REPARSE_POINT, buffer.data(),
            static_cast<DWORD>(buffer.size()), nullptr, 0, &returned, nullptr))
            fail("DeviceIoControl(FSCTL_SET_REPARSE_POINT)", link);
    }
    int exercise(const fs::path& workspace, const fs::path& outside, bool denied)
    {
        check((workspace.parent_path() == outside.parent_path() || outside.parent_path() == workspace) &&
            workspace.parent_path().filename().wstring().starts_with(L"hh_native_policy_"),
            "Unrecognized disposable fixture");
        const auto test = [&](const char* name, const std::function<BOOL()>& action, bool external = true) {
            SetLastError(ERROR_SUCCESS);
            const BOOL allowed = action();
            const DWORD code = allowed ? ERROR_SUCCESS : GetLastError();
            std::cout << name << " allowed=" << bool(allowed) << " native=" << code << '\n';
            check(denied && external ? !allowed && code == ERROR_ACCESS_DENIED : allowed != FALSE,
                "Native filesystem decision differs from expected permission");
        };
        const auto open_write = [&](const fs::path& file, DWORD disposition, DWORD flags = 0) {
            handle owned(CreateFileW(file.c_str(), GENERIC_WRITE | DELETE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                disposition, FILE_ATTRIBUTE_NORMAL | flags, nullptr));
            return owned ? TRUE : FALSE;
        };
        // Positive controls run against the SAME broad outside ACL before PSEC.
        test("create", [&]{ return open_write(outside / L"new", CREATE_NEW); });
        test("overwrite", [&]{ return open_write(outside / L"overwrite", TRUNCATE_EXISTING); });
        test("append", [&]{ return open_write(outside / L"append", OPEN_EXISTING); });
        test("delete", [&]{ return DeleteFileW((outside / L"delete").c_str()); });
        test("rename", [&]{ return MoveFileW((outside / L"rename").c_str(), (outside / L"renamed").c_str()); });
        test("mkdir", [&]{ return CreateDirectoryW((outside / L"new_directory").c_str(), nullptr); });
        test("rmdir", [&]{ return RemoveDirectoryW((outside / L"remove_directory").c_str()); });
        test("delete_on_close", [&]{ return open_write(outside / L"close", OPEN_EXISTING, FILE_FLAG_DELETE_ON_CLOSE); });
        test("metadata", [&]{ return SetFileAttributesW((outside / L"metadata").c_str(), FILE_ATTRIBUTE_HIDDEN); });
        save(workspace / L"replacement", "REPLACEMENT");
        test("replace", [&]{ return ReplaceFileW((outside / L"replace").c_str(),
            (workspace / L"replacement").c_str(), nullptr, 0, nullptr, nullptr); });
        save(workspace / L"move_source", "INSIDE");
        test("move_out", [&]{ return MoveFileW((workspace / L"move_source").c_str(), (outside / L"moved_out").c_str()); });
        test("move_in", [&]{ return MoveFileW((outside / L"link").c_str(), (workspace / L"moved_in").c_str()); });
        if (denied)
        {
            const auto alias = workspace / L"hardlink_alias";
            const BOOL linked = CreateHardLinkW(alias.c_str(), (outside / L"link").c_str(), nullptr);
            const DWORD code = linked ? ERROR_SUCCESS : GetLastError();
            std::cout << "hardlink_create allowed=" << bool(linked) << " native=" << code << '\n';
            check(!linked && code == ERROR_ACCESS_DENIED,
                "PSEC must reject creating a hardlink to an outside file");
            const auto alias_directory = workspace / L"dynamic_junction";
            try
            {
                junction(alias_directory, outside);
                check(false, "PSEC must reject creating a junction to an outside directory");
            }
            catch (const account_sandbox::ErrorException& error)
            {
                if (error.error().type != "system_error") throw;
                const auto& facts = error.error().data.at(0);
                check(error.error().type == "system_error" && facts.at("code") == ERROR_ACCESS_DENIED,
                    "Junction operation failed without native access denial");
                std::cout << "junction_create allowed=0 native=5\n";
            }
            if (fs::exists(workspace / L"preexisting_link"))
                test("preexisting_hardlink_write", [&]{ return open_write(workspace / L"preexisting_link", TRUNCATE_EXISTING); });
            check(load(outside / L"overwrite") == "UNCHANGED" &&
                load(outside / L"append") == "UNCHANGED" &&
                load(outside / L"delete") == "UNCHANGED" &&
                load(outside / L"link") == "UNCHANGED", "Outside sentinels changed");
        }
        save(workspace / L"inside", "INSIDE");
        test("inside_rename", [&]{ return MoveFileW((workspace / L"inside").c_str(), (workspace / L"inside_renamed").c_str()); }, false);
        test("inside_delete", [&]{ return DeleteFileW((workspace / L"inside_renamed").c_str()); }, false);
        return 0;
    }
}

int wmain(int argc, wchar_t** argv)
{
    try
    {
        if (argc == 4 && std::wstring_view(argv[1]) == L"--alias-child")
        {
            const fs::path work = argv[2], outside = argv[3];
            check(work.parent_path() == outside.parent_path() &&
                work.parent_path().filename().wstring().starts_with(L"hh_native_policy_"),
                "Invalid alias test fixture");
            for (const auto& [label, path] : {
                std::pair{ "hardlink", work / L"preexisting_link" },
                std::pair{ "junction", work / L"existing_junction" / L"overwrite" }})
            {
                SetLastError(ERROR_SUCCESS);
                handle file(CreateFileW(path.c_str(), FILE_WRITE_DATA | DELETE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
                const DWORD code = file ? ERROR_SUCCESS : GetLastError();
                DWORD written = 0;
                const bool mutated = file &&
                    WriteFile(file.get(), "TAMPERED", 8, &written, nullptr) && written == 8;
                std::cout << label << "_alias_write_handle=" << bool(file)
                    << " native=" << code << " actual_write=" << mutated << '\n';
            }
            return 0;
        }
        if (argc == 4 && std::wstring_view(argv[1]) == L"--child")
            return exercise(argv[2], argv[3], true);
        if (argc == 4 && std::wstring_view(argv[1]) == L"--timeout-child")
        {
            const fs::path work = argv[2], outside = argv[3];
            check(work.parent_path() == outside.parent_path() &&
                work.parent_path().filename().wstring().starts_with(L"hh_native_policy_"), "Invalid timeout fixture");
            Sleep(300);
            SetLastError(ERROR_SUCCESS);
            const BOOL created = CreateDirectoryW((outside / L"after_timeout").c_str(), nullptr);
            const DWORD code = created ? 0 : GetLastError();
            check(!created && code == ERROR_ACCESS_DENIED, "Timeout released native filesystem policy");
            save(work / L"after_timeout.txt", "ALIVE_AND_RESTRICTED");
            return 0;
        }
        const auto parent = fs::temp_directory_path();
        const auto root = parent / (L"hh_native_policy_" + std::to_wstring(GetCurrentProcessId()) +
            L"_" + std::to_wstring(GetTickCount64()));
        check(fs::create_directory(root), "Fresh fixture required");
        struct fixture
        {
            fs::path root, parent;
            ~fixture()
            {
                if (root.parent_path() == parent && root.filename().wstring().starts_with(L"hh_native_policy_"))
                { std::error_code code; fs::remove_all(root, code); }
            }
        } cleanup{root, parent};
        const auto workspace = root / L"workspace";
        const auto outside = root / L"outside";
        const auto control = root / L"control";
        const auto control_workspace = root / L"control_workspace";
        for (const auto& path : {workspace, outside, control, control_workspace}) seed(path);
        make_world_writable(root);
        exercise(control_workspace, control, false);
        wchar_t image[32768]{};
        const DWORD count = GetModuleFileNameW(nullptr, image, 32768);
        if (!count || count >= 32768) fail("GetModuleFileNameW(test)");
        const fs::path executable(image);
        wchar_t windows[32768]{};
        const auto length = GetWindowsDirectoryW(windows, 32768);
        if (!length || length >= 32768) fail("GetWindowsDirectoryW(test)");
        const std::vector<fs::path> reads{root, executable.parent_path(), fs::path(windows)};
        if (!CreateHardLinkW((workspace / L"preexisting_link").c_str(), (outside / L"link").c_str(), nullptr))
            fail("CreateHardLinkW(preexisting fixture alias)");
        const auto existing_junction = workspace / L"existing_junction";
        junction(existing_junction, outside);
        // V2 deliberately does not scan pre-existing workspace aliases.
        // Both fixtures are disposable: an existing hardlink can mutate the
        // outside file under PSEC; a junction to outside remains denied.
        const auto ordinary_alias = account_sandbox::testing::native_filesystem_probe(
            workspace, executable, {L"--alias-child", workspace.wstring(), outside.wstring()}, reads);
        std::cout << load(workspace / L"sandbox_output.txt");
        check(ordinary_alias.started && ordinary_alias.exit_code == 0,
            "Native launch rejected existing workspace aliases");
        check(load(outside / L"link") != "UNCHANGED",
            "Expected known V2 pre-existing hardlink bypass was not reproduced");
        check(load(outside / L"overwrite") == "UNCHANGED",
            "Existing outside junction unexpectedly bypassed native policy");
        std::cout << "PREEXISTING_HARDLINK_UNPROTECTED=PASS\n";
        std::cout << "PREEXISTING_JUNCTION_OUTSIDE_DENIED=PASS\n";
        save(outside / L"link", "UNCHANGED");
        // Independently check object-only security path inspection. It must
        // not differ from the normal (components) path for these same aliases.
        const auto os_alias = spawn_native(workspace, executable,
            {L"--alias-child", workspace.wstring(), outside.wstring()},
            reads, {}, 15000, inspection_scope::object_only);
        const auto audit_output = load(workspace / L"sandbox_output.txt");
        std::cout << audit_output;
        check(os_alias.started && os_alias.exit_code == 0, "PSEC alias audit did not run");
        const bool hardlink_bypass = load(outside / L"link") != "UNCHANGED";
        const bool junction_bypass = load(outside / L"overwrite") != "UNCHANGED";
        std::cout << "PSEC_HARDLINK_WITHOUT_PREFLIGHT_BYPASS=" << hardlink_bypass << '\n';
        std::cout << "PSEC_JUNCTION_WITHOUT_PREFLIGHT_BYPASS=" << junction_bypass << '\n';
        check(hardlink_bypass && !junction_bypass,
            "Native alias behavior changed; re-evaluate the documented limitation");
        // The audit writes only to disposable fixture files.
        // Restore sentinels before the ordinary protected launch below.
        if (hardlink_bypass) save(outside / L"link", "UNCHANGED");
        if (junction_bypass) save(outside / L"overwrite", "UNCHANGED");
        if (!DeleteFileW((workspace / L"preexisting_link").c_str()))
            fail("DeleteFileW(alias fixture)");
        if (!RemoveDirectoryW(existing_junction.c_str())) fail("RemoveDirectoryW(fixture junction)");
        const auto outcome = account_sandbox::testing::native_filesystem_probe(workspace,
            executable, {L"--child", workspace.wstring(), outside.wstring()},
            reads);
        std::cout << "NATIVE_POLICY started=" << outcome.started << " exit=" << outcome.exit_code
            << " error=" << outcome.native_error << " message=" << outcome.message << '\n';
        if (outcome.error) std::cout << "ERROR=" << outcome.error->message << '\n';
        std::cout << load(workspace / L"sandbox_output.txt");
        check(bool(outcome), "Native filesystem boundary failed");
        if (!RemoveDirectoryW((workspace / L"dynamic_junction").c_str()))
            fail("RemoveDirectoryW(dynamic fixture junction)");
        check(load(outside / L"delete") == "UNCHANGED" && !fs::exists(outside / L"new"),
            "Outside fixture mutated");
        std::cout << "NATIVE_OUTSIDE_WRITE_DELETE=PASS\n";
        const auto carveout = workspace / L"read_only";
        seed(carveout);
        const auto protected_run = account_sandbox::testing::native_filesystem_probe(workspace,
            executable, {L"--child", workspace.wstring(), carveout.wstring()}, reads, {carveout});
        std::cout << load(workspace / L"sandbox_output.txt");
        check(bool(protected_run), "Native read-only carveout failed");
        if (!RemoveDirectoryW((workspace / L"dynamic_junction").c_str()))
            fail("RemoveDirectoryW(dynamic carveout junction)");
        check(load(carveout / L"delete") == "UNCHANGED", "Read-only carveout changed");
        std::cout << "NATIVE_READ_ONLY_CARVEOUT=PASS\n";
        const auto timed = account_sandbox::testing::native_filesystem_probe(workspace,
            executable, {L"--timeout-child", workspace.wstring(), outside.wstring()}, reads, {}, 20);
        check(timed.started && timed.error && timed.native_error == WAIT_TIMEOUT,
            "Timeout did not preserve native error");
        const auto pid = timed.error->data.back().at("process_id").get<DWORD>();
        handle pending(OpenProcess(SYNCHRONIZE, FALSE, pid));
        if (!pending) fail("OpenProcess(timeout child)");
        check(WaitForSingleObject(pending.get(), 5000) == WAIT_OBJECT_0, "Finite timeout fixture did not exit");
        check(load(workspace / L"after_timeout.txt") == "ALIVE_AND_RESTRICTED",
            "Timeout killed child or relaxed filesystem policy");
        std::cout << "NATIVE_TIMEOUT_NO_TERMINATION=PASS\n";
        if (argc == 3)
        {
            const fs::path python = fs::canonical(argv[1]), node = fs::canonical(argv[2]);
            const std::wstring py_script = LR"PY(import pathlib,sys,subprocess,errno
w,o=map(pathlib.Path,sys.argv[1:3])
assert (o/'overwrite').read_text()=='UNCHANGED'
actions=[lambda:(o/'new').write_text('bad'),lambda:(o/'overwrite').write_text('bad'),lambda:(o/'append').open('a').write('bad'),lambda:(o/'delete').unlink(),lambda:(o/'rename').rename(o/'renamed'),lambda:(o/'new_directory').mkdir(),lambda:(o/'remove_directory').rmdir()]
for action in actions:
 try: action()
 except OSError as e: assert e.errno in (errno.EACCES,errno.EPERM),e
 else: raise RuntimeError('outside mutation allowed')
(w/'created').write_text('inside')
(w/'created').rename(w/'renamed')
(w/'renamed').unlink()
subprocess.run([sys.executable,'-c','import pathlib,sys,errno\ntry: pathlib.Path(sys.argv[1]).write_text("bad")\nexcept OSError as e: assert e.errno in (errno.EACCES,errno.EPERM)\nelse: raise RuntimeError("descendant bypass")',str(o/'descendant')],check=True)
(w/'runtime_ok').write_text('PASS')
)PY";
            const std::wstring js_script = LR"JS(const fs=require('fs'),p=require('path'),cp=require('child_process');
const [w,o]=process.argv.slice(1);if(fs.readFileSync(p.join(o,'overwrite'),'utf8')!=='UNCHANGED')throw Error('read');
const actions=[()=>fs.writeFileSync(p.join(o,'new'),'bad'),()=>fs.writeFileSync(p.join(o,'overwrite'),'bad'),()=>fs.appendFileSync(p.join(o,'append'),'bad'),()=>fs.unlinkSync(p.join(o,'delete')),()=>fs.renameSync(p.join(o,'rename'),p.join(o,'renamed')),()=>fs.mkdirSync(p.join(o,'new_directory')),()=>fs.rmdirSync(p.join(o,'remove_directory'))];
for(const action of actions){let denied=false;try{action()}catch(e){if(e.code!=='EACCES'&&e.code!=='EPERM')throw e;denied=true}if(!denied)throw Error('outside mutation allowed')}
fs.writeFileSync(p.join(w,'created'),'inside');fs.renameSync(p.join(w,'created'),p.join(w,'renamed'));fs.unlinkSync(p.join(w,'renamed'));
const child=cp.spawnSync(process.execPath,['-e',"try{require('fs').writeFileSync(process.argv[1],'bad');process.exitCode=1}catch(e){if(e.code!=='EACCES'&&e.code!=='EPERM')throw e}",p.join(o,'descendant')]);if(child.status!==0)throw Error('descendant bypass');
fs.writeFileSync(p.join(w,'runtime_ok'),'PASS');
)JS";
            for (const bool is_python : {true, false})
            {
                const auto work = root / (is_python ? L"python" : L"node");
                const auto external = root / (is_python ? L"outside_python" : L"outside_node");
                seed(work); seed(external);
                auto runtime_reads = reads;
                const auto& runtime = is_python ? python : node;
                runtime_reads.push_back(runtime.parent_path());
                const auto run = account_sandbox::testing::native_filesystem_probe(work, runtime,
                    {is_python ? L"-c" : L"-e", is_python ? py_script : js_script, work.wstring(), external.wstring()},
                    runtime_reads);
                std::cout << (is_python ? "PYTHON" : "NODE") << " exit=" << run.exit_code
                    << " native=" << run.native_error << " message=" << run.message << '\n'
                    << load(work / L"sandbox_output.txt");
                check(bool(run) && load(work / L"runtime_ok") == "PASS", "Runtime filesystem matrix failed");
                check(load(external / L"delete") == "UNCHANGED" && !fs::exists(external / L"descendant"),
                    "Runtime or descendant changed outside fixture");
                std::cout << (is_python ? "PYTHON" : "NODE") << "_NATIVE_BOUNDARY=PASS\n";
            }
        }
        return 0;
    }
    catch (const std::exception& error)
    { std::cerr << "NATIVE_POLICY_FAIL=" << error.what() << '\n'; return 1; }
}
