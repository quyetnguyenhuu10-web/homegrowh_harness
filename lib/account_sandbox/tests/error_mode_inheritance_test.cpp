#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <account_sandbox>

#include <filesystem>
#include <iostream>
#include <system_error>

int wmain(int argc, wchar_t** argv)
{
    constexpr UINT quiet = SEM_FAILCRITICALERRORS |
        SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX;
    if (argc == 2 && std::wstring_view(argv[1]) == L"--child")
    {
        const UINT mode = GetErrorMode();
        std::cout << "CHILD_ERROR_MODE=0x" << std::hex << mode << std::dec << '\n';
        return (mode & quiet) == quiet ? 0 : 30;
    }
    if (argc != 1) return 2;

    // The parent must NOT permanently acquire another error mode when it
    // creates a sandbox child; the child's inherited mode is the assertion.
    const UINT parent_before = GetErrorMode();
    wchar_t executable_buffer[32768]{};
    const DWORD length = GetModuleFileNameW(nullptr, executable_buffer, 32768);
    if (length == 0 || length >= 32768) return 3;

    const auto parent = std::filesystem::temp_directory_path();
    const auto workspace = parent /
        (L"hh_account_error_mode_test_" + std::to_wstring(GetCurrentProcessId()) +
            L"_" + std::to_wstring(GetTickCount64()));
    if (!std::filesystem::create_directory(workspace)) return 4;
    struct cleanup
    {
        std::filesystem::path root, parent;
        ~cleanup()
        {
            if (root.parent_path() != parent ||
                !root.filename().wstring().starts_with(L"hh_account_error_mode_test_"))
                return;
            std::error_code ignored;
            std::filesystem::remove_all(root, ignored);
        }
    } cleanup_fixture{workspace, parent};

    SetEnvironmentVariableW(L"HH_ACCOUNT_SANDBOX_TEST_SKIP_LOW", L"1");
    const auto outcome = account_sandbox::testing::local_token_probe(workspace,
        executable_buffer, {L"--child"},
        account_sandbox::testing::token_diagnostic_mode::codex_write_restricted);
    const UINT parent_after = GetErrorMode();
    std::cout << "CHILD_STARTED=" << outcome.started
              << " CHILD_EXIT=0x" << std::hex << outcome.exit_code
              << " PARENT_ERROR_MODE_BEFORE=0x" << parent_before
              << " PARENT_ERROR_MODE_AFTER=0x" << parent_after << std::dec
              << " MESSAGE=" << outcome.message << '\n';
    return outcome.started && outcome.exit_code == 0 &&
        parent_before == parent_after ? 0 : 1;
}
