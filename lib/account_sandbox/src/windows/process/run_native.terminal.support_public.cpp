#include "run_native.terminal.support_public.h"
#include "native_terminal_frame.h"
#include "native_terminal_text.h"
#include "child_stdio.h"
#include "pseudo_console.h"
#include "startup.h"
#include "command_line.h"
#include "stdio_io.h"
#include "error_mode.shared_leaf.h"
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "windows/access/contains_path.h"
#include <nlohmann/json.hpp>
#include <array>
#include <string_view>

namespace account_sandbox::detail
{
namespace
{
constexpr std::uint32_t maximum_request_bytes = 16 * 1024 * 1024;
constexpr std::uint32_t maximum_result_bytes = 65536;
constexpr wchar_t launcher_filename[] = L"hh_native_terminal_launcher_v1.exe";

std::string path_string(const std::filesystem::path& path) { return utf8(path.wstring()); }
std::filesystem::path trusted_launcher(const std::filesystem::path& workspace,
                                       const std::filesystem::path& selected)
{
    std::filesystem::path candidate = selected;
    if (candidate.empty())
    {
        std::array<wchar_t, 32768> buffer{};
        const DWORD count = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
        if (!count || count >= buffer.size())
            fail("GetModuleFileNameW(native launcher)");
        candidate =
            std::filesystem::path(std::wstring(buffer.data(), count)).parent_path() / launcher_filename;
    }
    else if (!candidate.is_absolute())
    {
        invalid("Trusted native terminal launcher must be an absolute path", candidate);
    }
    inspected_path trusted(candidate, false);
    if (contains_path(workspace, trusted.canonical))
        invalid("Trusted native terminal launcher cannot be inside writable workspace", candidate);
    return trusted.canonical;
}

nlohmann::json payload(const std::filesystem::path& workspace, const std::filesystem::path& executable,
                       const std::vector<std::wstring>& arguments,
                       const std::vector<std::filesystem::path>& read_only,
                       const std::vector<std::filesystem::path>& writes,
                       const std::vector<std::filesystem::path>& carveouts, inspection_scope scope,
                       const std::filesystem::path& working_directory, const std::wstring& executable_path,
                       const std::wstring& executable_pathext, environment_source environment,
                       network_access network, bool workspace_read_only, bool host_loopback, bool sandboxed)
{
    nlohmann::json data{{"workspace", path_string(workspace)},
                        {"executable", path_string(executable)},
                        {"cwd", path_string(working_directory)},
                        {"path", utf8(executable_path)},
                        {"pathext", utf8(executable_pathext)},
                        {"environment_source", environment == environment_source::caller_system
                                                   ? "caller_system"
                                                   : "account_profile"},
                        {"scope", scope == inspection_scope::components ? "components" : "object_only"},
                        {"network", static_cast<std::uint32_t>(network)},
                        {"host_loopback", host_loopback},
                        {"workspace_read_only", workspace_read_only},
                        {"sandboxed", sandboxed},
                        {"arguments", nlohmann::json::array()},
                        {"reads", nlohmann::json::array()},
                        {"writes", nlohmann::json::array()},
                        {"carveouts", nlohmann::json::array()}};
    for (const auto& arg : arguments)
        data["arguments"].push_back(utf8(arg));
    for (const auto& root : read_only)
        data["reads"].push_back(path_string(root));
    for (const auto& root : writes)
        data["writes"].push_back(path_string(root));
    for (const auto& root : carveouts)
        data["carveouts"].push_back(path_string(root));
    return data;
}

} // namespace

result spawn_native_terminal(const std::filesystem::path& workspace, const std::filesystem::path& executable,
                             const std::vector<std::wstring>& arguments,
                             const std::vector<std::filesystem::path>& read_only,
                             const std::vector<std::filesystem::path>& writes,
                             const std::vector<std::filesystem::path>& carveouts, inspection_scope scope,
                             child_stdio* stdio, const std::filesystem::path& working_directory,
                             std::uint16_t columns, std::uint16_t rows, const std::wstring& executable_path,
                             const std::wstring& executable_pathext, environment_source environment_source,
                             std::stop_token stop_token, HANDLE io_failure, network_access network,
                             const std::filesystem::path& terminal_launcher, bool workspace_read_only,
                             bool host_loopback, bool sandboxed)
{
    result output;
    try
    {
        if (!stdio || !columns || !rows)
            invalid("Native terminal requires ConPTY stdio");
        inspected_path inspected(workspace, true, scope);
        const auto& work = inspected.canonical;
        const auto cwd = working_directory.empty() ? work : working_directory;
        const auto launcher = trusted_launcher(work, terminal_launcher);
        auto specification = payload(work, executable, arguments, read_only, writes, carveouts, scope, cwd,
                                     executable_path, executable_pathext, environment_source, network,
                                     workspace_read_only, host_loopback, sandboxed)
                                 .dump();
        if (specification.size() > maximum_request_bytes)
            invalid("Native terminal request exceeds 16 MiB");

        SECURITY_ATTRIBUTES attributes{sizeof(attributes), nullptr, TRUE};
        HANDLE request_read_raw = nullptr, request_write_raw = nullptr;
        if (!CreatePipe(&request_read_raw, &request_write_raw, &attributes, 0))
            fail("CreatePipe(native request)");
        handle request_read(request_read_raw), request_write(request_write_raw);
        HANDLE result_read_raw = nullptr, result_write_raw = nullptr;
        if (!CreatePipe(&result_read_raw, &result_write_raw, &attributes, 0))
            fail("CreatePipe(native result)");
        handle result_read(result_read_raw), result_write(result_write_raw);
        if (!SetHandleInformation(request_write.get(), HANDLE_FLAG_INHERIT, 0) ||
            !SetHandleInformation(result_read.get(), HANDLE_FLAG_INHERIT, 0))
            fail("SetHandleInformation(native launcher pipes)");

        pseudo_console console(stdio->handles[0].get(), stdio->handles[1].get(), stdio->handles[3].get(),
                               columns, rows);
        handle job(CreateJobObjectW(nullptr, nullptr));
        if (!job)
            fail("CreateJobObjectW(native terminal)");
        console.bind_job(job.get());
        STARTUPINFOW basic{};
        basic.cb = sizeof(basic);
        process_startup startup(basic, job.get(), nullptr, {request_read.get(), result_write.get()},
                                console.get());
        const std::vector<std::wstring> launcher_args{
            L"--native-terminal", std::to_wstring(reinterpret_cast<std::uintptr_t>(request_read.get())),
            std::to_wstring(reinterpret_cast<std::uintptr_t>(result_write.get()))};
        const auto command = command_line(launcher, launcher_args);
        std::vector<wchar_t> mutable_command(command.begin(), command.end());
        mutable_command.push_back(L'\0');
        const auto environment =
            child_environment(work, executable_path, executable_pathext, environment_source);
        PROCESS_INFORMATION info{};
        {
            child_error_mode dialogs;
            if (!CreateProcessW(launcher.c_str(), mutable_command.data(), nullptr, nullptr, TRUE,
                                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                                const_cast<wchar_t*>(environment.data()), cwd.c_str(),
                                &startup.info.StartupInfo, &info))
                fail("CreateProcessW(native terminal launcher)", launcher);
        }
        handle process(info.hProcess), thread(info.hThread);
        output.started = true;
        // The launcher owns its inherited pipe ends; only the host keeps
        // the write/read halves. Do not leak any of them to the PSEC child.
        request_read = handle{};
        result_write = handle{};
        for (unsigned i = 0; i < 3; ++i)
            stdio->handles[i].reset();
        console.announce(info.dwProcessId);
        send_frame(request_write.get(), specification, maximum_request_bytes);
        request_write = handle{};

        io_stop stop(stop_token);
        const HANDLE waits[]{process.get(), stop.event.get(), io_failure ? io_failure : stop.event.get()};
        const DWORD waited = WaitForMultipleObjects(io_failure ? 3 : 2, waits, FALSE, MAXDWORD);
        if (waited != WAIT_OBJECT_0)
        {
            const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
            output.native_error = code;
            output.error = native_error("WaitForMultipleObjects(native terminal launcher)", code,
                                        waited == WAIT_FAILED ? "win32" : "wait_status");
            if (stop_token.stop_requested())
                output.error->type = "cancelled";
            output.error->data.push_back(
                {{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
            output.message = output.error->message;
            return output;
        }
        DWORD exit_code = 0;
        if (!GetExitCodeProcess(process.get(), &exit_code))
            fail("GetExitCodeProcess(native terminal launcher)");
        output.exit_code = exit_code;
        // A forced kill can close the pipe without a status message.
        // In that case preserve the real process exit code as before.
        std::uint32_t size = 0;
        DWORD transferred = 0;
        const BOOL status_read = ReadFile(result_read.get(), &size, sizeof(size), &transferred, nullptr);
        const DWORD status_read_error = status_read ? ERROR_SUCCESS : GetLastError();
        const bool status_missing =
            !(status_read && transferred == sizeof(size) && size && size <= maximum_result_bytes);
        if (!status_missing)
        {
            std::string bytes(size, '\0');
            read_all(result_read.get(), bytes.data(), bytes.size(),
                     "ReadFile(native terminal launcher status)");
            auto reported = nlohmann::json::parse(bytes);
            if (!reported.at("error").is_null())
                output.error = reported.at("error").get<Error>();
            output.exit_code = reported.at("exit_code").get<std::uint32_t>();
        }
        else if (output.exit_code)
        {
            output.error = Error{"account_sandbox",
                                 "process",
                                 "process_exit",
                                 "Native terminal launcher exited without status",
                                 {{{"exit_code", output.exit_code}, {"process_id", info.dwProcessId}}},
                                 {}};
            if (!status_read)
                output.error->causes.push_back(
                    native_error("ReadFile(native terminal launcher status)", status_read_error));
            else
                output.error->data.push_back({{"transferred", transferred}, {"frame_size", size}});
        }
        if (!output.error && output.exit_code)
            output.error = Error{"account_sandbox",
                                 "process",
                                 "process_exit",
                                 "Child exited nonzero",
                                 {{{"exit_code", output.exit_code}}},
                                 {}};
        output.message = output.error ? output.error->message : "Native terminal completed";
        console.finish(output);
        // TerminateJobObject intentionally ends the entire terminal job,
        // including its trusted launcher, before the launcher can write a
        // status frame. A broken status pipe in that case is not a launch
        // failure, but only when the kill was successfully acknowledged.
        // Preserve the original HHError (with its Win32 cause) otherwise.
        if (status_missing && console.kill_acknowledged() && output.error &&
            output.error->source == "account_sandbox" && output.error->operation == "process" &&
            output.error->type == "process_exit" &&
            output.error->message == "Native terminal launcher exited without status")
        {
            output.error.reset();
            output.terminated_by_request = true;
            output.message = "Native terminal terminated by requested kill";
        }
        return output;
    }
    catch (const std::exception& e)
    {
        auto failed = error_result(e, std::move(output.error));
        failed.started = output.started;
        return failed;
    }
}
} // namespace account_sandbox::detail
