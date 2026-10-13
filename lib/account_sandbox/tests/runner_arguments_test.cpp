#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <account_sandbox>
#include "windows/process/runner_policy.h"
#include "windows/process/environment.h"

#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace
{
    namespace fs = std::filesystem;
    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }
}

int wmain()
{
    namespace fs = std::filesystem;
    const auto parent = fs::temp_directory_path();
    const auto root = parent / (L"hh_runner_arguments_" +
        std::to_wstring(GetCurrentProcessId()) + L"_" +
        std::to_wstring(GetTickCount64()));
    if (!fs::create_directory(root)) return 2;
    struct cleanup_guard
    {
        fs::path target;
        ~cleanup_guard()
        {
            if (target.parent_path() == fs::temp_directory_path() &&
                target.filename().wstring().starts_with(L"hh_runner_arguments_"))
            {
                std::error_code ignored;
                fs::remove_all(target, ignored);
            }
        }
    } cleanup{root};
    try
    {
        // Reproduces a command string too long for CreateProcessWithLogonW.
        // The binary payload must round-trip all arguments without truncation.
        const std::wstring large_script =
            L"console.log('Hello, world')\n" + std::wstring(1800, L'x') +
            L"\nconsole.log(\"Tiếng Việt 中文 🧪\");";
        const std::vector<std::wstring> input{
            L"-e", large_script, L"C:\\workspace\\file with spaces.txt",
            L"", L"backslash\\\"quotes\"", L"argument with\r\nnewlines"};
        const auto output = account_sandbox::testing::roundtrip_runner_arguments(root, input);
        require(output == input, "Runner argument round-trip changed an argument");
        require(fs::directory_iterator(root) == fs::directory_iterator{},
            "Runner argument file was not cleaned up");

        bool rejected_nul = false;
        try
        {
            const std::vector<std::wstring> invalid{std::wstring(L"hello\0world", 11)};
            (void)account_sandbox::testing::roundtrip_runner_arguments(root, invalid);
        }
        catch (const std::exception&) { rejected_nul = true; }
        require(rejected_nul, "Embedded NUL should be rejected");
        require(fs::directory_iterator(root) == fs::directory_iterator{},
            "Rejected payload left a file in the fixture");

        // Runner contract: PATH/PATHEXT discovery is supplied by the host,
        // not reconstructed from the dedicated sandbox user's profile. This
        // test does not log on as a sandbox account or spawn any child process.
        const std::wstring path = L"C:\\Program Files\\Python311;D:\\runtime\\node;C:\\Windows\\System32";
        const std::wstring pathext = L".COM;.EXE;.BAT;.CMD";
        auto encoded = account_sandbox::detail::encode_runner_request(
            {L"-c", L"print('hello')"}, {}, {}, {}, root, 120, 30, path, pathext);
        auto decoded = account_sandbox::detail::decode_runner_request(std::move(encoded));
        require(decoded.executable_path == path && decoded.executable_pathext == pathext,
            "Runner payload discarded host command-discovery environment");
        require(decoded.columns == 120 && decoded.rows == 30 &&
            decoded.arguments == std::vector<std::wstring>({L"-c", L"print('hello')"}),
            "Runner payload changed PTY dimensions or command arguments");
        const auto block = account_sandbox::detail::child_environment(root, path, pathext);
        const auto contains = [&](const std::wstring& line) {
            for (std::size_t start = 0; start < block.size() && block[start] != L'\0'; )
            {
                const auto end = block.find(L'\0', start);
                // Windows environment variable keys are case-insensitive;
                // preserve the original key spelling from the runner block.
                if (_wcsicmp(block.substr(start, end - start).c_str(), line.c_str()) == 0) return true;
                start = end + 1;
            }
            return false;
        };
        require(contains(L"PATH=" + path) && contains(L"PATHEXT=" + pathext),
            "Restricted child did not receive the host PATH/PATHEXT");
        require(contains(L"USERPROFILE=" + (root / L".account_sandbox").wstring()),
            "Sandbox child must not inherit the developer's USERPROFILE");

        std::cout << "RUNNER_ARGUMENTS_LONG_SCRIPT=PASS chars="
            << large_script.size() << '\n';
        std::cout << "RUNNER_ARGUMENTS_ROUNDTRIP=PASS count="
            << output.size() << '\n';
        std::cout << "RUNNER_ARGUMENTS_TEMP_CLEANUP=PASS\n";
        std::cout << "RUNNER_HOST_COMMAND_PATH=PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "RUNNER_ARGUMENTS=FAIL " << error.what() << '\n';
        return 1;
    }
}
