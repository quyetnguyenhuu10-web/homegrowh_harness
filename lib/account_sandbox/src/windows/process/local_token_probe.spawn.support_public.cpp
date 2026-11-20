#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "windows/identity/token_information.h"
#include "windows/identity/parse_sid.h"
#include "windows/identity/sid_text.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <bcrypt.h>
#include <array>
#include <fstream>
#include <sstream>
#include <iomanip>
#include <cstring>
#include <memory>
#include <vector>
#include "local_token_probe.spawn.support_public.h"
#include "command_line.h"
#include "error_mode.shared_leaf.h"
#include "startup.h"
#include "windows/token/token.h"
namespace account_sandbox::detail
{
result spawn_with_restricted_token(HANDLE parent_token, const std::wstring& restriction_sid,
                                   const std::filesystem::path& workspace,
                                   const std::filesystem::path& executable,
                                   const std::vector<std::wstring>& args, DWORD timeout, bool low_integrity,
                                   testing::token_diagnostic_mode mode)
{
    result out;
    handle token(restricted_token(parent_token, restriction_sid, low_integrity, mode));
    const auto expected_workspace = std::filesystem::weakly_canonical(workspace);
    if (!std::filesystem::is_directory(expected_workspace))
        invalid("Workspace no longer exists");

    if (mode == testing::token_diagnostic_mode::workspace_write_sid_only ||
        mode == testing::token_diagnostic_mode::workspace_write_sid_only_low_integrity)
    {
        // Research diagnostic: capture the ACTUAL restricted token
        // list handed to the child, not just the intended arguments.
        // This file lives only inside the disposable test workspace.
        auto sid_info = token_information(token.get(), TokenRestrictedSids);
        const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(sid_info.data());
        std::ofstream report(expected_workspace / L"token_restriction_diagnostic.txt",
                             std::ios::binary | std::ios::trunc);
        if (!report)
            invalid("Unable to write token diagnostic inside workspace");
        report << "TOKEN_IS_RESTRICTED=" << (IsTokenRestricted(token.get()) != FALSE) << '\n';
        report << "TOKEN_RESTRICTING_SID_COUNT=" << groups->GroupCount << '\n';
        local_alloc expected(parse_sid(restriction_sid));
        bool only_capability = groups->GroupCount == 1;
        for (DWORD i = 0; i < groups->GroupCount; ++i)
        {
            const auto& entry = groups->Groups[i];
            report << "TOKEN_RESTRICTING_SID_" << i << "=";
            // These are ephemeral SIDs, not secret account material.
            const auto sid = sid_text(entry.Sid);
            // ConvertStringSidToStringSidW emits ASCII S-1-... text.
            for (wchar_t ch : sid)
                report << static_cast<char>(ch);
            report << '\n';
            if (!EqualSid(entry.Sid, expected.ptr))
                only_capability = false;
        }
        report << "TOKEN_ONLY_CAPABILITY=" << only_capability << '\n';
        const auto label = token_information(token.get(), TokenIntegrityLevel);
        const auto* level = reinterpret_cast<const TOKEN_MANDATORY_LABEL*>(label.data());
        report << "TOKEN_INTEGRITY_LEVEL=";
        for (wchar_t ch : sid_text(level->Label.Sid))
            report << static_cast<char>(ch);
        report << '\n';
        if (!only_capability)
            invalid("Actual restricted token is not capability-only");
    }

    // Explicitly use a separate mutable state directory underneath the
    // workspace. No fallback to the host user's profile/cache.
    auto home = expected_workspace / L".account_sandbox";
    auto temp = home / L"temp";
    auto cache = home / L"cache";
    std::filesystem::create_directories(temp);
    std::filesystem::create_directories(cache);
    std::wstring env;
    const auto add = [&](std::wstring_view key, const std::wstring& value)
    {
        env.append(key);
        env.push_back(L'=');
        env.append(value);
        env.push_back(L'\0');
    };
    wchar_t sysroot[32768]{};
    if (!GetEnvironmentVariableW(L"SystemRoot", sysroot, 32768))
        fail("GetEnvironmentVariableW(SystemRoot)");
    add(L"SystemRoot", sysroot);
    add(L"windir", sysroot);
    auto inherited_environment = [&](const wchar_t* name)
    {
        const DWORD count = GetEnvironmentVariableW(name, nullptr, 0);
        if (!count)
            return std::wstring{};
        std::wstring result(count, L'\0');
        const DWORD length = GetEnvironmentVariableW(name, result.data(), count);
        if (length == 0 || length >= count)
            return std::wstring{};
        result.resize(length);
        return result;
    };
    const bool codex_diagnostic =
        mode == testing::token_diagnostic_mode::codex_write_restricted ||
        mode == testing::token_diagnostic_mode::workspace_write_sid_only ||
        mode == testing::token_diagnostic_mode::workspace_write_sid_only_low_integrity ||
        mode == testing::token_diagnostic_mode::full_restricted;
    const auto inherited_path = inherited_environment(L"PATH");
    add(L"PATH",
        codex_diagnostic && !inherited_path.empty() ? inherited_path : std::wstring(sysroot) + L"\\System32");
    if (codex_diagnostic)
    {
        const auto pathext = inherited_environment(L"PATHEXT");
        if (!pathext.empty())
            add(L"PATHEXT", pathext);
    }
    add(L"USERPROFILE", home.wstring());
    add(L"HOME", home.wstring());
    add(L"APPDATA", home.wstring());
    add(L"LOCALAPPDATA", home.wstring());
    add(L"TEMP", temp.wstring());
    add(L"TMP", temp.wstring());
    add(L"PIP_CACHE_DIR", cache.wstring());
    add(L"PYTHONDONTWRITEBYTECODE", L"1");
    add(L"PYTHONNOUSERSITE", L"1");
    add(L"NPM_CONFIG_CACHE", cache.wstring());
    add(L"NPM_CONFIG_PREFIX", (home / L"npm").wstring());
    env.push_back(L'\0');

    auto cmd = command_line(executable, args);
    std::vector<wchar_t> buffer(cmd.begin(), cmd.end());
    buffer.push_back(L'\0');
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    const wchar_t desktop[] = L"winsta0\\default";
    std::wstring assigned_desktop;
    if (codex_diagnostic)
    {
        const DWORD count = GetEnvironmentVariableW(L"HH_ACCOUNT_PRIVATE_DESKTOP", nullptr, 0);
        if (count)
        {
            assigned_desktop.resize(count);
            const DWORD length =
                GetEnvironmentVariableW(L"HH_ACCOUNT_PRIVATE_DESKTOP", assigned_desktop.data(), count);
            if (length == 0 || length >= count)
                fail("GetEnvironmentVariableW(private desktop)");
            assigned_desktop.resize(length);
            assigned_desktop = L"Winsta0\\" + assigned_desktop;
            startup.lpDesktop = assigned_desktop.data();
        }
        else
            startup.lpDesktop = const_cast<wchar_t*>(desktop);
    }
    handle input, output;
    if (codex_diagnostic)
    {
        // Codex launches non-TTY commands with explicit stdio handles
        // and CREATE_NO_WINDOW, not DETACHED_PROCESS with invalid
        // console handles. Keep all output within the test workspace.
        SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
        input = handle(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &security,
                                   OPEN_EXISTING, 0, nullptr));
        if (!input)
            fail("CreateFileW(NUL)");
        output = handle(CreateFileW((expected_workspace / L"sandbox_output.txt").c_str(), GENERIC_WRITE,
                                    FILE_SHARE_READ | FILE_SHARE_WRITE, &security, CREATE_ALWAYS,
                                    FILE_ATTRIBUTE_NORMAL, nullptr));
        if (!output)
            fail("CreateFileW(sandbox_output.txt)");
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = input.get();
        startup.hStdOutput = output.get();
        startup.hStdError = output.get();
    }
    handle job(CreateJobObjectW(nullptr, nullptr));
    if (!job)
        fail("CreateJobObjectW");
    process_startup extended(startup, job.get(), nullptr,
                             codex_diagnostic ? std::vector<HANDLE>{input.get(), output.get()}
                                              : std::vector<HANDLE>{});
    PROCESS_INFORMATION info{};
    {
        child_error_mode no_error_dialogs;
        if (!CreateProcessAsUserW(token.get(), executable.c_str(), buffer.data(), nullptr, nullptr,
                                  codex_diagnostic ? TRUE : FALSE,
                                  EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT |
                                      (codex_diagnostic ? CREATE_NO_WINDOW : DETACHED_PROCESS),
                                  env.data(), expected_workspace.c_str(), &extended.info.StartupInfo, &info))
            fail("CreateProcessAsUserW(restricted token)");
    }
    handle process(info.hProcess), thread(info.hThread);
    out.started = true;
    const DWORD waited = WaitForSingleObject(process.get(), timeout);
    if (waited != WAIT_OBJECT_0)
    {
        const auto code = waited == WAIT_TIMEOUT ? WAIT_TIMEOUT : GetLastError();
        out.native_error = code;
        out.error = native_error("WaitForSingleObject(token diagnostic)", code,
                                 waited == WAIT_TIMEOUT ? "wait_status" : "win32");
        if (waited == WAIT_TIMEOUT)
            out.error->type = "timeout";
        out.error->data.push_back({{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
        out.message = out.error->message;
        return out;
    }
    DWORD exit_code = 0;
    if (!GetExitCodeProcess(process.get(), &exit_code))
        fail("GetExitCodeProcess");
    out.exit_code = exit_code;
    out.message = exit_code == 0 ? "Token probe completed"
                  : exit_code == 0xC0000142
                      ? "STATUS_DLL_INIT_FAILED (0xC0000142): child failed during DLL initialization"
                      : "Token probe exited nonzero";
    if (exit_code)
        out.error = Error{
            "account_sandbox", "token_probe", "process_exit", out.message, {{{"exit_code", exit_code}}}, {}};
    return out;
}
} // namespace account_sandbox::detail
