#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "detached.windows.support_public.h"
#include "process_launch.h"
#include "../../process/process_config.h"

#include "../../error/error.shared_leaf.h"
#include "appcontainer.h"

#include <Windows.h>

#include <array>
#include <limits>
#include <string>
#include <string_view>
#include <vector>

namespace sandbox::detail::process::windows
{
namespace
{
std::wstring quote_argument(std::wstring_view text)
{
    if (!text.empty() && text.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
        return std::wstring(text);
    std::wstring quoted = L"\"";
    std::size_t slashes = 0;
    for (const wchar_t ch : text)
    {
        if (ch == L'\\')
        {
            ++slashes;
            continue;
        }
        if (ch == L'"')
        {
            quoted.append(slashes * 2 + 1, L'\\');
            quoted.push_back(L'"');
        }
        else
        {
            quoted.append(slashes, L'\\');
            quoted.push_back(ch);
        }
        slashes = 0;
    }
    quoted.append(slashes * 2, L'\\');
    quoted.push_back(L'"');
    return quoted;
}

Result<std::wstring> wide_argument(std::string_view text, std::size_t index)
{
    if (text.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
        return Result<std::wstring>::failure(sandbox::detail::make_error(
            "launch_detached", "invalid_argument", "argument exceeds UTF-8 conversion limit",
            {{"argument_index", index}, {"size", text.size()}}));
    if (text.empty())
        return Result<std::wstring>::success(std::wstring{});
    const int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
                                          static_cast<int>(text.size()), nullptr, 0);
    if (!count)
        return Result<std::wstring>::failure(sandbox::detail::make_native_error(
            "MultiByteToWideChar(launch_detached argument)", GetLastError()));
    std::wstring wide(static_cast<std::size_t>(count), L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()),
                             wide.data(), count))
        return Result<std::wstring>::failure(sandbox::detail::make_native_error(
            "MultiByteToWideChar(launch_detached argument)", GetLastError()));
    return Result<std::wstring>::success(std::move(wide));
}

Result<std::wstring> build_command_line(const detached_process_request& request)
{
    std::wstring command = quote_argument(request.executable.wstring());
    for (std::size_t i = 0; i < request.arguments.size(); ++i)
    {
        auto argument = wide_argument(request.arguments[i], i);
        if (argument.error)
            return Result<std::wstring>::failure(std::move(*argument.error));
        command += L' ';
        command += quote_argument(*argument.value);
    }
    return Result<std::wstring>::success(std::move(command));
}

Result<unique_handle> open_null(DWORD access)
{
    SECURITY_ATTRIBUTES attributes{};
    attributes.nLength = sizeof(attributes);
    attributes.bInheritHandle = TRUE;
    HANDLE handle = CreateFileW(L"NUL", access, FILE_SHARE_READ | FILE_SHARE_WRITE, &attributes,
                                OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle == INVALID_HANDLE_VALUE)
        return Result<unique_handle>::failure(
            sandbox::detail::make_native_error("CreateFileW(NUL detached stdio)", GetLastError()));
    return Result<unique_handle>::success(own_handle(handle));
}
} // namespace

Result<detached_process_info> launch_detached(const detached_process_request& request)
{
    // A child can inherit the caller's Job even if we never create one.
    // Request breakaway if needed; the containing Job must explicitly
    // permit it, otherwise Windows fails the operation rather than silently
    // leave the detached child tied to the caller's lifetime.
    BOOL in_job = FALSE;
    if (!IsProcessInJob(GetCurrentProcess(), nullptr, &in_job))
        return Result<detached_process_info>::failure(
            sandbox::detail::make_native_error("IsProcessInJob(launch_detached)", GetLastError()));
    process_request scope;
    scope.config = request.config;
    scope.runtime_config = request.runtime_config;
    scope.network = request.network;
    const process_config selected = use_process_config(scope);

    appcontainer_security security;
    auto initialized = security.initialize(selected.filesystem, selected.network);
    if (initialized.error)
        return Result<detached_process_info>::failure(std::move(*initialized.error));

    // No pipe to the caller and no Job Object. These inherited device
    // handles remain valid when the launcher or Agent Session exits.
    auto input = open_null(GENERIC_READ);
    if (input.error)
        return Result<detached_process_info>::failure(std::move(*input.error));
    auto output = open_null(GENERIC_WRITE);
    if (output.error)
        return Result<detached_process_info>::failure(std::move(*output.error));
    auto errors = open_null(GENERIC_WRITE);
    if (errors.error)
        return Result<detached_process_info>::failure(std::move(*errors.error));
    const std::array<HANDLE, 3> inherited{static_cast<HANDLE>(input.value->get()),
                                          static_cast<HANDLE>(output.value->get()),
                                          static_cast<HANDLE>(errors.value->get())};

    auto attributes = create_attribute_list();
    if (attributes.error)
        return Result<detached_process_info>::failure(std::move(*attributes.error));
    auto security_applied =
        security.apply(static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributes.value->get()));
    if (security_applied.error)
        return Result<detached_process_info>::failure(std::move(*security_applied.error));
    auto handles_applied =
        inherit_handles(static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributes.value->get()), inherited);
    if (handles_applied.error)
        return Result<detached_process_info>::failure(std::move(*handles_applied.error));
    auto command = build_command_line(request);
    if (command.error)
        return Result<detached_process_info>::failure(std::move(*command.error));

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.StartupInfo.wShowWindow = SW_HIDE;
    startup.StartupInfo.hStdInput = inherited[0];
    startup.StartupInfo.hStdOutput = inherited[1];
    startup.StartupInfo.hStdError = inherited[2];
    startup.lpAttributeList = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributes.value->get());

    auto command_line_buffer = std::vector<wchar_t>(command.value->begin(), command.value->end());
    command_line_buffer.push_back(L'\0');
    PROCESS_INFORMATION info{};
    const std::wstring executable = request.executable.wstring();
    const std::wstring directory = request.working_directory.wstring();
    const bool cli_owned = GetEnvironmentVariableW(L"HH_CLI_JOB_BOUND", nullptr, 0) != 0;
    const DWORD creation_flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT |
                                 (in_job && !cli_owned ? CREATE_BREAKAWAY_FROM_JOB : 0);
    if (!CreateProcessW(executable.c_str(), command_line_buffer.data(), nullptr, nullptr, TRUE,
                        creation_flags, nullptr, directory.c_str(), &startup.StartupInfo, &info))
    {
        Error error = sandbox::detail::make_native_error("CreateProcessW(detached)", GetLastError(),
                                                         request.executable);
        error.data.front()["working_directory"] = sandbox::detail::error_path_text(request.working_directory);
        error.data.front()["caller_in_job"] = in_job != FALSE;
        error.data.front()["breakaway_requested"] = in_job && !cli_owned;
        return Result<detached_process_info>::failure(std::move(error));
    }

    unique_handle process_handle = own_handle(info.hProcess);
    unique_handle thread = own_handle(info.hThread);
    DWORD cleanup_error = ERROR_SUCCESS;
    suspended_process_guard cleanup(static_cast<HANDLE>(process_handle.get()), &cleanup_error);
    if (ResumeThread(static_cast<HANDLE>(thread.get())) == static_cast<DWORD>(-1))
    {
        Error failure = sandbox::detail::make_native_error("ResumeThread(detached)", GetLastError());
        DWORD termination_error = ERROR_SUCCESS;
        if (!TerminateProcess(static_cast<HANDLE>(process_handle.get()), ERROR_PROCESS_ABORTED))
            termination_error = GetLastError();
        if (termination_error == ERROR_SUCCESS)
            cleanup.release();
        return Result<detached_process_info>::failure(
            attach_suspended_cleanup_error(std::move(failure), termination_error));
    }
    cleanup.release();
    return Result<detached_process_info>::success(detached_process_info{info.dwProcessId});
}
} // namespace sandbox::detail::process::windows
