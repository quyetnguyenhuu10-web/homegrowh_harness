#include "backend.h"
#include "utf.h"

#include <Windows.h>
#include <filesystem>
#include <string>
#include <utility>
#include <vector>

namespace computer_use::detail::windows
{
    namespace
    {
        struct Handle final
        {
            HANDLE value = nullptr;
            explicit Handle(HANDLE handle = nullptr) noexcept : value(handle) {}
            ~Handle() noexcept { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
            Handle(const Handle&) = delete;
            Handle& operator=(const Handle&) = delete;
        };

        // Microsoft C runtime CommandLineToArgvW-compatible quoting.
        std::wstring quote_argument(const std::wstring& argument)
        {
            std::wstring result = L"\"";
            unsigned slashes = 0;
            for (const auto character : argument)
            {
                if (character == L'\\')
                {
                    ++slashes;
                    continue;
                }
                if (character == L'"')
                {
                    result.append(slashes * 2 + 1, L'\\');
                    result += L'"';
                }
                else
                {
                    result.append(slashes, L'\\');
                    result += character;
                }
                slashes = 0;
            }
            result.append(slashes * 2, L'\\');
            result += L'"';
            return result;
        }
    }

    Result<std::uint32_t> launch_app(const LaunchRequest& request)
    {
        constexpr std::string_view operation = "launch_app";
        if (request.executable.empty())
            return Result<std::uint32_t>::failure(error(operation, "validation_error",
                "An absolute executable path is required"));
        const std::wstring executable = wide(request.executable, operation);
        const std::filesystem::path path(executable);
        if (!path.is_absolute())
            return Result<std::uint32_t>::failure(error(operation, "validation_error",
                "The executable path must be absolute", {{"executable", request.executable}}));
        SetLastError(ERROR_SUCCESS);
        const DWORD attributes = GetFileAttributesW(executable.c_str());
        if (attributes == INVALID_FILE_ATTRIBUTES)
            return Result<std::uint32_t>::failure(os_error(operation, "GetFileAttributesW", GetLastError(), "win32"));
        if (attributes & FILE_ATTRIBUTE_DIRECTORY)
            return Result<std::uint32_t>::failure(error(operation, "validation_error",
                "The executable path refers to a directory", {{"executable", request.executable}}));

        std::wstring directory;
        if (!request.working_directory.empty())
        {
            directory = wide(request.working_directory, operation);
            if (!std::filesystem::path(directory).is_absolute())
                return Result<std::uint32_t>::failure(error(operation, "validation_error",
                    "Working directory must be absolute", {{"working_directory", request.working_directory}}));
            SetLastError(ERROR_SUCCESS);
            const DWORD directory_attributes = GetFileAttributesW(directory.c_str());
            if (directory_attributes == INVALID_FILE_ATTRIBUTES)
                return Result<std::uint32_t>::failure(os_error(operation, "GetFileAttributesW", GetLastError(), "win32"));
            if (!(directory_attributes & FILE_ATTRIBUTE_DIRECTORY))
                return Result<std::uint32_t>::failure(error(operation, "validation_error",
                    "Working directory must be an existing directory", {{"working_directory", request.working_directory}}));
        }

        std::wstring command_line = quote_argument(executable);
        for (const auto& item : request.arguments)
        {
            command_line += L' ';
            command_line += quote_argument(wide(item, operation));
        }
        // Windows CreateProcessW accepts at most 32767 UTF-16 code units.
        if (command_line.size() >= 32767)
            return Result<std::uint32_t>::failure(error(operation, "validation_error",
                "Command line is longer than the Windows process creation limit"));
        std::vector<wchar_t> buffer(command_line.begin(), command_line.end());
        buffer.push_back(L'\0');

        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        PROCESS_INFORMATION process{};
        SetLastError(ERROR_SUCCESS);
        const BOOL created = CreateProcessW(executable.c_str(), buffer.data(), nullptr, nullptr,
            FALSE, 0, nullptr, directory.empty() ? nullptr : directory.c_str(), &startup, &process);
        if (!created)
            return Result<std::uint32_t>::failure(os_error(operation, "CreateProcessW", GetLastError(), "win32"));
        Handle process_handle(process.hProcess);
        Handle thread_handle(process.hThread);
        return Result<std::uint32_t>::success(static_cast<std::uint32_t>(process.dwProcessId));
    }
}
