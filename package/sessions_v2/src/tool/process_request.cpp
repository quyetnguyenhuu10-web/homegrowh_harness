#include "process_request.h"
#include <error/error.shared_leaf.h>
#include <Windows.h>
#include <limits>
namespace sessions_v2::detail
{
    std::wstring wide(std::string_view value)
    {
        if (value.empty()) return {};
        if (value.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
            throw ErrorException(Error{"sessions_v2", "encode_argument", "validation_error",
                "UTF-8 input exceeds the Win32 conversion size limit", {{{"size", value.size()}}}, {}});
        const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
            value.data(), static_cast<int>(value.size()), nullptr, 0);
        if (!size) {
            const auto code = GetLastError();
            throw ErrorException(Error{"sessions_v2", "MultiByteToWideChar", "win32_error",
                std::error_code(code, std::system_category()).message(),
                {{{"code", code}, {"category", "win32"}}}, {}});
        }
        std::wstring result(size, L'\0');
        if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
            static_cast<int>(value.size()), result.data(), size))
        {
            const auto code = GetLastError();
            throw ErrorException(Error{"sessions_v2", "MultiByteToWideChar", "win32_error",
                std::error_code(code, std::system_category()).message(),
                {{{"code", code}, {"category", "win32"}}}, {}});
        }
        return result;
    }
    account_sandbox::native_request process_request(const std::filesystem::path& workspace,
        const RuntimeRequirements& runtime, const std::filesystem::path& executable,
        const std::filesystem::path& cwd, const std::vector<std::string>& arguments, std::string&& initial_input)
    {
        account_sandbox::native_request request;
        request.workspace = workspace;
        request.working_directory = cwd;
        request.executable = executable;
        request.terminal_launcher = runtime.terminal_launcher_executable;
        request.read_only_paths = runtime.read_execute_roots;
        request.write_paths = runtime.write_paths;
        request.workspace_read_only = runtime.workspace_read_only;
        request.network = runtime.network;
        request.host_loopback = runtime.host_loopback;
        request.deny_write_paths.push_back(runtime.runtime_path);
        for (const auto& argument : arguments) request.arguments.push_back(wide(argument));
        request.stdin_data = std::move(initial_input);
        request.timeout_ms = (std::numeric_limits<std::uint32_t>::max)();
        return request;
    }
}
