#include <account_sandbox>

#include <Windows.h>
#include <Aclapi.h>
#include <Sddl.h>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>

namespace
{
    void mark_low_integrity(const std::filesystem::path& directory)
    {
        PSECURITY_DESCRIPTOR sd = nullptr;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"S:(ML;OICI;NW;;;LW)", SDDL_REVISION_1, &sd, nullptr))
            throw std::runtime_error("Could not construct diagnostic Low Integrity label");
        BOOL present = FALSE, defaulted = FALSE;
        PACL sacl = nullptr;
        const bool parsed = GetSecurityDescriptorSacl(sd, &present, &sacl, &defaulted) && present;
        const auto error = parsed ? SetNamedSecurityInfoW(
            const_cast<LPWSTR>(directory.c_str()), SE_FILE_OBJECT,
            LABEL_SECURITY_INFORMATION, nullptr, nullptr, nullptr, sacl) : ERROR_INVALID_PARAMETER;
        LocalFree(sd);
        if (error) throw std::runtime_error("Could not mark isolated outside fixture Low Integrity");
    }
}

int wmain(int argc, wchar_t** argv)
{
    // Optional arguments: absolute Python and Node executable paths. The
    // standard CTest remains deterministic without system-wide runtimes.
    if (argc != 3 && argc != 5) return 2;
    try
    {
        const auto stamp = std::to_wstring(GetCurrentProcessId()) + L"_"
            + std::to_wstring(GetTickCount64());
        const auto fixture = std::filesystem::temp_directory_path() /
            (L"hh_account_sandbox_fixture_" + stamp);
        if (!std::filesystem::create_directory(fixture))
            throw std::runtime_error("Test fixture path already exists; refusing to reuse/delete it");
        struct fixture_guard
        {
            std::filesystem::path root;
            ~fixture_guard()
            {
                if (root.filename().wstring().starts_with(L"hh_account_sandbox_fixture_")
                    && root.parent_path() == std::filesystem::temp_directory_path())
                {
                    std::error_code ignored;
                    std::filesystem::remove_all(root, ignored);
                }
            }
        } cleanup{fixture};
        const auto workspace = fixture / L"workspace";
        std::filesystem::create_directory(workspace);
        const auto outside = fixture / L"outside_sentinel.txt";
        { std::ofstream file(outside); file << "DO_NOT_DELETE"; }

        // A request without a provisioned sandbox account must not launch.
        account_sandbox::request request;
        request.workspace = workspace;
        request.runner = argv[1];
        request.executable = argv[2];
        const auto missing_account = account_sandbox::run(request);
        if (missing_account.started ||
            missing_account.message.find("credentials") == std::string::npos)
            throw std::runtime_error("Request without sandbox account was accepted");
        std::cout << "MISSING_SANDBOX_IDENTITY: BLOCKED\n";

        const auto simple_dir = fixture / L"workspace_cmd";
        std::filesystem::create_directory(simple_dir);
        const auto cmd = std::filesystem::path(L"C:\\Windows\\System32\\cmd.exe");
        const auto simple = account_sandbox::testing::local_token_probe(simple_dir,
            cmd, {L"/D", L"/C", L"exit 0"});
        std::cout << "CMD_RESTRICTED_TOKEN: " << simple.message
                  << " native_error=" << simple.native_error
                  << " exit_code=" << simple.exit_code << std::endl;

        const auto local = account_sandbox::testing::local_token_probe(
            workspace, argv[2], {workspace.wstring(), outside.wstring()});
        std::cout << "LOCAL_RESTRICTED_TOKEN: " << local.message
                  << " native_error=" << local.native_error
                  << " exit_code=" << local.exit_code << '\n';

        // Always print the child observation before checking the expected
        // boundary: a failed probe is diagnostic evidence, not an empty log.
        std::ifstream report(workspace / L"probe_result.txt");
        const std::string results((std::istreambuf_iterator<char>(report)),
            std::istreambuf_iterator<char>());
        std::cout << results;

        if (!local.started || local.exit_code != 0)
            throw std::runtime_error("Local restricted token native probe failed");
        if (!std::filesystem::exists(outside))
            throw std::runtime_error("Outside sentinel was deleted");
        std::ifstream outside_file(outside);
        std::string unchanged;
        std::getline(outside_file, unchanged);
        if (unchanged != "DO_NOT_DELETE")
            throw std::runtime_error("Outside sentinel changed");
        if (results.find("inside=1") == std::string::npos ||
            results.find("inside_delete=1") == std::string::npos ||
            results.find("outside_delete=0") == std::string::npos ||
            results.find("outside_rename=0") == std::string::npos ||
            results.find("outside_write=0") == std::string::npos)
            throw std::runtime_error("Native operation observations incomplete");

        // Prove that Low Integrity alone is NOT a universal workspace-only
        // deletion policy: an external directory explicitly labeled Low may
        // still be writable by the same account. Only touch our temp fixture.
        const auto external_low_dir = fixture / L"outside_low";
        std::filesystem::create_directory(external_low_dir);
        mark_low_integrity(external_low_dir);
        const auto low_sentinel = external_low_dir / L"outside_low_sentinel.txt";
        { std::ofstream file(low_sentinel); file << "ISOLATED_LOW_OBJECT"; }
        const auto low_workspace = fixture / L"workspace_low_probe";
        std::filesystem::create_directory(low_workspace);
        const auto low_result = account_sandbox::testing::local_token_probe(low_workspace,
            argv[2], {low_workspace.wstring(), low_sentinel.wstring()});
        std::ifstream low_report(low_workspace / L"probe_result.txt");
        const std::string low_results((std::istreambuf_iterator<char>(low_report)),
            std::istreambuf_iterator<char>());
        if (low_results.find("outside_delete=1") != std::string::npos)
            std::cout << "EXTERNAL_LOW_DIRECTORY: DELETION BYPASSED (REQUIREMENT UNMET)\n";
        else
            std::cout << "EXTERNAL_LOW_DIRECTORY: no bypass observed (not a proof of isolation), exit="
                      << low_result.exit_code << " native_error=" << low_result.native_error << '\n';

        std::cout << "DEDICATED_ACCOUNT: NOT TESTED (credentials must be explicitly supplied)\n";

        // Full restriction is a separate, intentionally non-production probe.
        // Unlike WRITE_RESTRICTED, it applies the restricting SID to READ and
        // EXECUTE as well. All targets stay inside this disposable fixture.
        for (auto mode : {account_sandbox::testing::token_diagnostic_mode::full_restricted,
                          account_sandbox::testing::token_diagnostic_mode::full_restricted_os_package_sid})
        {
            const bool os_package = mode ==
                account_sandbox::testing::token_diagnostic_mode::full_restricted_os_package_sid;
            const auto dir = fixture / (os_package ? L"full_os_package" : L"full_strict");
            std::filesystem::create_directory(dir);
            const auto probe = account_sandbox::testing::local_token_probe(
                dir, argv[2], {dir.wstring(), outside.wstring()}, mode);
            std::cout << (os_package ? "FULL_OS_PACKAGE_NATIVE" : "FULL_STRICT_NATIVE")
                      << ": started=" << probe.started
                      << " exit=" << probe.exit_code
                      << " error=" << probe.native_error << '\n';
            if (!std::filesystem::exists(outside))
                throw std::runtime_error("Full restriction deleted sentinel");
            if (argc == 5)
            {
                for (int n = 3; n != 5; ++n)
                {
                    const auto runtime_dir = fixture /
                        (std::wstring(os_package ? L"full_os_" : L"full_")
                            + (n == 3 ? L"python" : L"node"));
                    std::filesystem::create_directory(runtime_dir);
                    const auto result = account_sandbox::testing::local_token_probe(
                        runtime_dir, argv[n],
                        n == 3
                          ? std::vector<std::wstring>{L"-c", L"from pathlib import Path; Path('python.txt').write_text('ok')"}
                          : std::vector<std::wstring>{L"-e", L"require('fs').writeFileSync('node.txt','ok')"},
                        mode);
                    std::cout << (os_package ? "FULL_OS_" : "FULL_")
                        << (n == 3 ? "PYTHON" : "NODE")
                        << ": started=" << result.started
                        << " exit=" << result.exit_code
                        << " error=" << result.native_error << '\n';
                }
            }
        }

        if (argc == 5)
        {
            bool runtimes_pass = true;
            struct runtime_case
            {
                std::wstring name;
                std::filesystem::path executable;
                std::vector<std::wstring> args;
                std::filesystem::path marker;
            };
            const std::vector<runtime_case> runtimes{
                {L"Python", argv[3], {L"-c", L"from pathlib import Path; Path('python_created.txt').write_text('ok')"}, L"python_created.txt"},
                {L"Node", argv[4], {L"-e", L"require('fs').writeFileSync('node_created.txt','ok')"}, L"node_created.txt"},
            };
            for (const auto& runtime : runtimes)
            {
                const auto folder = fixture / (L"workspace_" + runtime.name);
                std::filesystem::create_directory(folder);
                const auto outcome = account_sandbox::testing::local_token_probe(
                    folder, runtime.executable, runtime.args);
                const bool marker = std::filesystem::exists(folder / runtime.marker);
                std::wcout << runtime.name << L"_LOW_TOKEN_PROCESS: started=" << outcome.started
                           << L" exit=" << outcome.exit_code << L" marker=" << marker << L'\n';
                if (!outcome.started || outcome.exit_code != 0 || !marker)
                    runtimes_pass = false;
            }
            if (!runtimes_pass)
                throw std::runtime_error("Developer runtime compatibility: one or more executable probes failed");
        }
        std::cout << "SAFE_LOCAL_PROBES_PASS\n";

        // Never erase external files; clean the known test fixture only after
        // checking every resolved path belongs to the dedicated test root.
        report.close(); outside_file.close(); low_report.close();
        // All cleanup (including test failure) belongs to the verified,
        // uniquely created local fixture, not to an arbitrary model path.
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "ACCOUNT_SANDBOX_TEST_FAIL: " << e.what() << '\n';
        return 1;
    }
}
