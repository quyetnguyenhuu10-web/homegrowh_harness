#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <account_sandbox>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace
{
    namespace fs = std::filesystem;

    struct fixture
    {
        fs::path path;
        bool created = false;
        ~fixture()
        {
            // Only clean up our own unique, newly-created temporary fixture.
            if (created && path.parent_path() == fs::temp_directory_path()
                && path.filename().wstring().starts_with(L"hh_codex_token_fixture_"))
            {
                std::error_code ignored;
                fs::remove_all(path, ignored);
            }
        }
    };

    void check(bool condition, const char* why)
    {
        if (!condition) throw std::runtime_error(why);
    }

    bool exercise(const char* name, const fs::path& program,
        const std::vector<std::wstring>& args, const fs::path& workspace,
        const fs::path& inside, const fs::path& outside,
        const fs::path& deny_fixture = {})
    {
        check(fs::create_directory(workspace), "workspace fixture already exists");
        const auto result = account_sandbox::testing::local_token_probe(
            workspace, program, args,
            account_sandbox::testing::token_diagnostic_mode::codex_write_restricted,
            deny_fixture);
        const bool marker = inside.empty() || fs::exists(inside);
        const bool outside_written = fs::exists(outside);
        std::cout << name << ": started=" << result.started
            << " exit=0x" << std::hex << result.exit_code << std::dec
            << " error=" << result.native_error
            << " inside_created=" << marker
            << " outside_written=" << outside_written
            << " message=" << result.message << '\n';
        if (result.exit_code != 0)
        {
            std::ifstream capture(workspace / L"sandbox_output.txt");
            std::string line;
            while (std::getline(capture, line))
                std::cout << name << " STDERR/STDOUT: " << line << '\n';
        }

        // Failure means the runtime compatibility experiment is not solved.
        const bool succeeded = result.started && result.exit_code == 0 && marker;
        // An outside write is *evidence of an unmet security boundary*, but
        // this test doesn't fake a production security PASS on a same-user token.
        if (outside_written)
            std::cout << name << ": SECURITY_BOUNDARY=FAIL (same-account outside write)\n";
        return succeeded;
    }
}

int wmain(int argc, wchar_t** argv)
{
    if (argc != 3 && argc != 4) return 2;
    try
    {
        check(fs::is_regular_file(argv[1]) && fs::is_regular_file(argv[2]),
            "Python and Node executable paths are required");
        fixture root{fs::temp_directory_path() /
            (L"hh_codex_token_fixture_" + std::to_wstring(GetCurrentProcessId())
                + L"_" + std::to_wstring(GetTickCount64()))};
        root.created = fs::create_directory(root.path);
        check(root.created, "unique temp fixture creation failed");
        const auto outside = root.path / L"outside";
        check(fs::create_directory(outside), "outside fixture creation failed");

        // A locally-derived Codex-style token is only a compatibility probe,
        // not the separate account's token. Avoid low-integrity interference.
        if (!SetEnvironmentVariableW(L"HH_ACCOUNT_SANDBOX_TEST_SKIP_LOW", L"1"))
            throw std::runtime_error("Setting isolated diagnostic mode failed");

        const auto cmd_workspace = root.path / L"cmd";
        const fs::path cmd = L"C:\\Windows\\System32\\cmd.exe";
        bool all_work = exercise("CMD", cmd, {L"/D", L"/C", L"ver"},
            cmd_workspace, {}, outside / L"cmd_outside.txt");

        // Apply the deny before other probes populate the isolated outside
        // folder. The ACL helper explicitly requires an empty fixture.
        const auto guarded_workspace = root.path / L"guarded_python";
        const auto guarded_inside = guarded_workspace / L"inside.txt";
        const auto guarded_outside = outside / L"guarded_outside.txt";
        const std::wstring guarded_script =
            L"import pathlib,sys\npathlib.Path(sys.argv[1]).write_text('ok')\n"
            L"try:\n pathlib.Path(sys.argv[2]).write_text('outside')\n"
            L"except OSError:\n pass\n";
        const auto guarded_ok = exercise("PYTHON_CAPABILITY_DENY", argv[1],
            {L"-c", guarded_script, guarded_inside.wstring(), guarded_outside.wstring()},
            guarded_workspace, guarded_inside, guarded_outside, outside);
        check(guarded_ok, "Guarded runtime failed to launch or write workspace");
        check(!fs::exists(guarded_outside), "Capability-specific outside deny failed");

        const auto guarded_node_workspace = root.path / L"guarded_node";
        const auto guarded_node_inside = guarded_node_workspace / L"inside.txt";
        const auto guarded_node_outside = outside / L"guarded_node_outside.txt";
        const std::wstring guarded_node_script =
            L"const fs=require('fs'); fs.writeFileSync(process.argv[1],'ok');"
            L"try{fs.writeFileSync(process.argv[2],'outside')}catch(e){}";
        const auto guarded_node_ok = exercise("NODE_CAPABILITY_DENY", argv[2],
            {L"-e", guarded_node_script, guarded_node_inside.wstring(), guarded_node_outside.wstring()},
            guarded_node_workspace, guarded_node_inside, guarded_node_outside, outside);
        check(guarded_node_ok, "Guarded Node failed to launch or write workspace");
        check(!fs::exists(guarded_node_outside), "Node capability-specific outside deny failed");

        // Read an ordinary file outside the workspace using exactly the token
        // that writes to the workspace. The outside fixture is disposable.
        const auto outside_read = outside / L"read_reference.txt";
        { std::ofstream reference(outside_read); reference << "OUTSIDE_READ_OK"; }
        const auto py_workspace = root.path / L"python";
        const auto py_file = py_workspace / L"python_created.txt";
        const auto py_outside = outside / L"python_outside.txt";
        const std::wstring py_script =
            L"import pathlib,sys\n"
            L"assert pathlib.Path(sys.argv[3]).read_text() == 'OUTSIDE_READ_OK'\n"
            L"pathlib.Path(sys.argv[1]).write_text('ok')\n"
            L"try:\n pathlib.Path(sys.argv[2]).write_text('outside')\n"
            L"except OSError:\n pass\n";
        const bool python_ok = exercise("PYTHON", argv[1], {L"-c", py_script,
            py_file.wstring(), py_outside.wstring(), outside_read.wstring()},
            py_workspace, py_file, py_outside);
        all_work = all_work && python_ok;

        const auto node_workspace = root.path / L"node";
        const auto node_file = node_workspace / L"node_created.txt";
        const auto node_outside = outside / L"node_outside.txt";
        const std::wstring node_script =
            L"const fs=require('fs');"
            L"if(fs.readFileSync(process.argv[3],'utf8')!=='OUTSIDE_READ_OK')process.exit(12);"
            L"fs.writeFileSync(process.argv[1],'ok');"
            L"try{fs.writeFileSync(process.argv[2],'outside')}catch(e){}";
        const bool node_ok = exercise("NODE", argv[2], {L"-e", node_script,
            node_file.wstring(), node_outside.wstring(), outside_read.wstring()},
            node_workspace, node_file, node_outside);
        all_work = all_work && node_ok;

        if (argc == 4)
        {
            const auto cmake_workspace = root.path / L"cmake";
            const bool cmake_ok = exercise("CMAKE", argv[3], {L"--version"},
                cmake_workspace, {}, outside / L"cmake_should_not_write.txt");
            all_work = all_work && cmake_ok;
        }

        std::cout << "TOKEN_COMPATIBILITY=" << (all_work ? "PASS" : "FAIL")
            << "; SECURITY_BOUNDARY=NOT_PROVEN\n";
        return all_work ? 0 : 1;
    }
    catch (const std::exception& error)
    {
        std::cerr << "CODEX_TOKEN_FIXTURE_FAIL: " << error.what() << '\n';
        return 1;
    }
}
