#include "process_internal.h"

#include "../../error/error_schema.h"

#include <algorithm>
#include <cstddef>
#include <limits>
#include <string_view>

namespace sandbox::detail::process::windows
{
    void attribute_list_deleter::operator()(void* value) const noexcept
    {
        if (value == nullptr)
            return;
        auto* attributes = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(value);
        DeleteProcThreadAttributeList(attributes);
        HeapFree(GetProcessHeap(), 0, value);
    }

    namespace
    {
        struct heap_free_deleter
        {
            void operator()(void* value) const noexcept
            {
                if (value != nullptr)
                    HeapFree(GetProcessHeap(), 0, value);
            }
        };

        using unique_heap_memory = std::unique_ptr<void, heap_free_deleter>;

        std::wstring quote_argument(std::wstring_view argument)
        {
            if (!argument.empty()
                && argument.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
            {
                return std::wstring(argument);
            }

            std::wstring output;
            output.push_back(L'\"');
            std::size_t backslashes = 0;
            for (const wchar_t value : argument)
            {
                if (value == L'\\')
                {
                    ++backslashes;
                    continue;
                }
                if (value == L'\"')
                {
                    output.append(backslashes * 2 + 1, L'\\');
                    output.push_back(L'\"');
                    backslashes = 0;
                    continue;
                }
                output.append(backslashes, L'\\');
                backslashes = 0;
                output.push_back(value);
            }
            output.append(backslashes * 2, L'\\');
            output.push_back(L'\"');
            return output;
        }
    }

    suspended_process_guard::suspended_process_guard(
        HANDLE process,
        DWORD* cleanup_error) noexcept
        : process_(process), cleanup_error_(cleanup_error)
    {
    }

    suspended_process_guard::~suspended_process_guard()
    {
        if (active_ && process_ != nullptr)
        {
            if (!TerminateProcess(process_, ERROR_PROCESS_ABORTED)
                && cleanup_error_ != nullptr)
            {
                *cleanup_error_ = GetLastError();
            }
        }
    }

    void suspended_process_guard::release() noexcept
    {
        active_ = false;
    }

    Error attach_suspended_cleanup_error(Error primary, DWORD cleanup_error)
    {
        if (cleanup_error == ERROR_SUCCESS)
            return primary;

        Error cleanup = sandbox::detail::make_native_error(
            "TerminateProcess",
            cleanup_error);
        return sandbox::detail::make_error(
            "abort_suspended_process",
            "operation_failed",
            "sandbox process setup failed and suspended-process cleanup failed",
            nullptr,
            {std::move(primary), std::move(cleanup)});
    }

    Result<std::wstring> command_line(const process_request& request)
    {
        std::wstring command = quote_argument(request.executable.wstring());
        for (std::size_t index = 0; index < request.arguments.size(); ++index)
        {
            const auto& arg = request.arguments[index];
            if (arg.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
                return Result<std::wstring>::failure(sandbox::detail::make_error(
                    "run_process", "invalid_argument",
                    "Process argument exceeds UTF-8 conversion limit",
                    {{"argument_index", index}, {"size", arg.size()}}));
            std::wstring wide;
            if (!arg.empty())
            {
                const int required = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                    arg.data(), static_cast<int>(arg.size()), nullptr, 0);
                if (!required)
                    return Result<std::wstring>::failure(sandbox::detail::make_native_error(
                        "MultiByteToWideChar(process argument)", GetLastError()));
                wide.resize(static_cast<std::size_t>(required));
                if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                        arg.data(), static_cast<int>(arg.size()), wide.data(), required))
                    return Result<std::wstring>::failure(sandbox::detail::make_native_error(
                        "MultiByteToWideChar(process argument)", GetLastError()));
            }
            command.push_back(L' ');
            command += quote_argument(wide);
        }
        return Result<std::wstring>::success(std::move(command));
    }

    Result<unique_attribute_list> create_attribute_list(
        const appcontainer_security& security,
        const std::array<HANDLE, 3>& inherited_handles)
    {
        SIZE_T bytes = 0;
        InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
        if (bytes == 0)
        {
            return Result<unique_attribute_list>::failure(
                sandbox::detail::make_native_error(
                    "InitializeProcThreadAttributeList(size)",
                    GetLastError()));
        }

        unique_heap_memory storage(
            HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, bytes));
        if (!storage)
        {
            return Result<unique_attribute_list>::failure(sandbox::detail::make_error(
                "HeapAlloc(process attributes)", "resource_error",
                "HeapAlloc returned null",
                {{"api", "HeapAlloc"}, {"bytes", bytes}}));
        }

        auto* list = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.get());
        if (!InitializeProcThreadAttributeList(list, 2, 0, &bytes))
        {
            return Result<unique_attribute_list>::failure(
                sandbox::detail::make_native_error(
                    "InitializeProcThreadAttributeList",
                    GetLastError()));
        }

        unique_attribute_list attributes(storage.release());

        auto security_result = security.apply(list);
        if (security_result.error)
            return Result<unique_attribute_list>::failure(
                std::move(*security_result.error));
        if (!UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                const_cast<HANDLE*>(inherited_handles.data()),
                sizeof(HANDLE) * inherited_handles.size(),
                nullptr,
                nullptr))
        {
            return Result<unique_attribute_list>::failure(
                sandbox::detail::make_native_error(
                    "UpdateProcThreadAttribute(HANDLE_LIST)",
                    GetLastError()));
        }
        return Result<unique_attribute_list>::success(std::move(attributes));
    }

    DWORD timeout_value(const std::chrono::milliseconds timeout)
    {
        if (timeout.count() <= 0)
            return 1;
        return static_cast<DWORD>((std::min)(
            timeout.count(),
            static_cast<long long>(INFINITE - 1)));
    }
}
