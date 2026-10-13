#include "native_terminal_launcher.h"
#include "native_launch.h"
#include "child_stdio.h"
#include "pseudo_console.h"
#include "startup.h"
#include "command_line.h"
#include "environment.h"
#include "stdio_io.h"
#include "error_mode.h"
#include "error/error.h"
#include "windows/resource.h"
#include <nlohmann/json.hpp>
#include <array>
#include <string_view>
#include <limits>

namespace account_sandbox::detail
{
    namespace
    {
        constexpr std::uint32_t maximum_request_bytes = 16 * 1024 * 1024;
        constexpr std::uint32_t maximum_result_bytes = 65536;
        constexpr wchar_t launcher_filename[] = L"hh_native_terminal_launcher_v1.exe";

        std::string utf8(std::wstring_view value)
        {
            if (value.empty()) return {};
            if (value.size() > INT_MAX) invalid("Launcher Unicode field too long");
            const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
            if (!length) fail("WideCharToMultiByte(launcher)");
            std::string bytes(length, '\0');
            if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), bytes.data(), length, nullptr, nullptr) != length)
                fail("WideCharToMultiByte(launcher data)");
            return bytes;
        }

        std::wstring wide(std::string_view value)
        {
            if (value.empty()) return {};
            if (value.size() > INT_MAX) invalid("Launcher UTF-8 field too long");
            const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), nullptr, 0);
            if (!length) fail("MultiByteToWideChar(launcher)");
            std::wstring chars(length, L'\0');
            if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), chars.data(), length) != length)
                fail("MultiByteToWideChar(launcher data)");
            return chars;
        }

        std::string path_string(const std::filesystem::path& path) { return utf8(path.wstring()); }
        std::filesystem::path parse_path(const nlohmann::json& value)
        { return std::filesystem::path(wide(value.get<std::string>())); }

        void write_all(HANDLE destination, const void* bytes, std::size_t length)
        {
            const auto* cursor = static_cast<const char*>(bytes);
            while (length) {
                const DWORD chunk = static_cast<DWORD>((std::min)(length, std::size_t(65536)));
                DWORD written = 0;
                if (!WriteFile(destination, cursor, chunk, &written, nullptr)) fail("WriteFile(native launcher pipe)");
                if (!written) invalid("Native launcher pipe made no write progress");
                cursor += written;
                length -= written;
            }
        }

        void read_all(HANDLE source, void* bytes, std::size_t length,
            const char* operation = "ReadFile(native launcher request)")
        {
            auto* cursor = static_cast<char*>(bytes);
            while (length) {
                DWORD transferred = 0;
                if (!ReadFile(source, cursor, static_cast<DWORD>((std::min)(length, std::size_t(65536))),
                    &transferred, nullptr)) fail(operation);
                if (!transferred) invalid("Truncated native launcher request");
                cursor += transferred;
                length -= transferred;
            }
        }

        void send_frame(HANDLE pipe, const std::string& data, std::uint32_t limit)
        {
            if (data.size() > limit) invalid("Native launcher frame exceeds size limit");
            const auto size = static_cast<std::uint32_t>(data.size());
            write_all(pipe, &size, sizeof(size));
            write_all(pipe, data.data(), data.size());
        }

        std::string receive_frame(HANDLE pipe, std::uint32_t limit)
        {
            std::uint32_t size = 0;
            read_all(pipe, &size, sizeof(size));
            if (!size || size > limit) invalid("Invalid native launcher frame length");
            std::string data(size, '\0');
            read_all(pipe, data.data(), data.size());
            return data;
        }

        std::filesystem::path trusted_launcher(const std::filesystem::path& workspace)
        {
            std::array<wchar_t, 32768> buffer{};
            const DWORD count = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
            if (!count || count >= buffer.size()) fail("GetModuleFileNameW(native launcher)");
            const auto candidate = std::filesystem::path(std::wstring(buffer.data(), count)).parent_path()
                / launcher_filename;
            inspected_path trusted(candidate, false);
            if (contains_path(workspace, trusted.canonical))
                invalid("Trusted native terminal launcher cannot be inside writable workspace", candidate);
            return trusted.canonical;
        }

        nlohmann::json payload(const std::filesystem::path& workspace,
            const std::filesystem::path& executable, const std::vector<std::wstring>& arguments,
            const std::vector<std::filesystem::path>& read_only,
            const std::vector<std::filesystem::path>& carveouts,
            inspection_scope scope, const std::filesystem::path& working_directory,
            const std::wstring& executable_path, const std::wstring& executable_pathext,
            environment_source environment, network_access network)
        {
            nlohmann::json data{{"workspace", path_string(workspace)},
                {"executable", path_string(executable)}, {"cwd", path_string(working_directory)},
                {"path", utf8(executable_path)}, {"pathext", utf8(executable_pathext)},
                {"environment_source", environment == environment_source::caller_system ? "caller_system" : "account_profile"},
                {"scope", scope == inspection_scope::components ? "components" : "object_only"},
                {"network", static_cast<std::uint32_t>(network)},
                {"arguments", nlohmann::json::array()}, {"reads", nlohmann::json::array()},
                {"carveouts", nlohmann::json::array()}};
            for (const auto& arg : arguments) data["arguments"].push_back(utf8(arg));
            for (const auto& root : read_only) data["reads"].push_back(path_string(root));
            for (const auto& root : carveouts) data["carveouts"].push_back(path_string(root));
            return data;
        }

        HANDLE inherited_pipe_handle(const wchar_t* text)
        {
            if (!text || !*text) invalid("Native launcher pipe handle is missing");
            std::size_t end = 0;
            const auto value = std::stoull(text, &end, 10);
            if (end != wcslen(text) || value > (std::numeric_limits<std::uintptr_t>::max)())
                invalid("Invalid native launcher pipe handle");
            auto raw = reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(value));
            DWORD flags = 0;
            if (!GetHandleInformation(raw, &flags)) fail("GetHandleInformation(native launcher)");
            return raw;
        }
    }

    int native_terminal_launcher_main(int argc, wchar_t** argv)
    {
        if (argc != 4 || std::wstring_view(argv[1]) != L"--native-terminal") return 121;
        handle source;
        handle response;
        try {
            source = handle(inherited_pipe_handle(argv[2]));
            response = handle(inherited_pipe_handle(argv[3]));
            const auto data = nlohmann::json::parse(receive_frame(source.get(), maximum_request_bytes));
            source = handle{}; // Never give the model a privileged configuration handle.
            // The response pipe must not be inherited by the sandbox child.
            if (!SetHandleInformation(response.get(), HANDLE_FLAG_INHERIT, 0))
                fail("SetHandleInformation(native launcher status)");
            const auto workspace = parse_path(data.at("workspace"));
            const auto executable = parse_path(data.at("executable"));
            const auto cwd = parse_path(data.at("cwd"));
            std::vector<std::wstring> args;
            std::vector<std::filesystem::path> reads, carveouts;
            for (const auto& entry : data.at("arguments")) args.push_back(wide(entry.get<std::string>()));
            for (const auto& entry : data.at("reads")) reads.push_back(parse_path(entry));
            for (const auto& entry : data.at("carveouts")) carveouts.push_back(parse_path(entry));
            const auto mode = data.at("environment_source") == "caller_system"
                ? environment_source::caller_system : environment_source::account_profile;
            const auto scope = data.at("scope") == "components"
                ? inspection_scope::components : inspection_scope::object_only;
            const auto network = static_cast<network_access>(
                data.value("network", std::uint32_t{0}));
            auto result = spawn_native(workspace, executable, args, reads, carveouts, MAXDWORD,
                scope, nullptr, cwd, 0, 0, wide(data.at("path").get<std::string>()),
                wide(data.at("pathext").get<std::string>()), mode, {}, nullptr, true, network);
            const nlohmann::json status{{"started", result.started}, {"exit_code", result.exit_code},
                {"error", result.error ? nlohmann::json(*result.error) : nlohmann::json(nullptr)}};
            send_frame(response.get(), status.dump(), maximum_result_bytes);
            return result.error ? 120 : static_cast<int>(result.exit_code);
        } catch (const std::exception& e) {
            try {
                if (response) {
                    const auto error = capture_error(e);
                    send_frame(response.get(), nlohmann::json{{"started", false}, {"exit_code", 120},
                        {"error", error}}.dump(), maximum_result_bytes);
                }
            } catch (...) {}
            return 120;
        }
    }

    result spawn_native_terminal(const std::filesystem::path& workspace,
        const std::filesystem::path& executable, const std::vector<std::wstring>& arguments,
        const std::vector<std::filesystem::path>& read_only,
        const std::vector<std::filesystem::path>& carveouts, inspection_scope scope,
        child_stdio* stdio, const std::filesystem::path& working_directory,
        std::uint16_t columns, std::uint16_t rows,
        const std::wstring& executable_path, const std::wstring& executable_pathext,
        environment_source environment_source, std::stop_token stop_token, HANDLE io_failure,
        network_access network)
    {
        result output;
        try {
            if (!stdio || !columns || !rows) invalid("Native terminal requires ConPTY stdio");
            inspected_path inspected(workspace, true, scope);
            const auto& work = inspected.canonical;
            const auto cwd = working_directory.empty() ? work : working_directory;
            const auto launcher = trusted_launcher(work);
            auto specification = payload(work, executable, arguments, read_only, carveouts,
                scope, cwd, executable_path, executable_pathext, environment_source, network).dump();
            if (specification.size() > maximum_request_bytes)
                invalid("Native terminal request exceeds 16 MiB");

            SECURITY_ATTRIBUTES attributes{sizeof(attributes), nullptr, TRUE};
            HANDLE request_read_raw = nullptr, request_write_raw = nullptr;
            if (!CreatePipe(&request_read_raw, &request_write_raw, &attributes, 0)) fail("CreatePipe(native request)");
            handle request_read(request_read_raw), request_write(request_write_raw);
            HANDLE result_read_raw = nullptr, result_write_raw = nullptr;
            if (!CreatePipe(&result_read_raw, &result_write_raw, &attributes, 0)) fail("CreatePipe(native result)");
            handle result_read(result_read_raw), result_write(result_write_raw);
            if (!SetHandleInformation(request_write.get(), HANDLE_FLAG_INHERIT, 0)
                || !SetHandleInformation(result_read.get(), HANDLE_FLAG_INHERIT, 0))
                fail("SetHandleInformation(native launcher pipes)");

            pseudo_console console(*stdio, columns, rows);
            handle job(CreateJobObjectW(nullptr, nullptr));
            if (!job) fail("CreateJobObjectW(native terminal)");
            console.bind_job(job.get());
            STARTUPINFOW basic{};
            basic.cb = sizeof(basic);
            process_startup startup(basic, job.get(), nullptr,
                {request_read.get(), result_write.get()}, console.get());
            const std::vector<std::wstring> launcher_args{L"--native-terminal",
                std::to_wstring(reinterpret_cast<std::uintptr_t>(request_read.get())),
                std::to_wstring(reinterpret_cast<std::uintptr_t>(result_write.get()))};
            const auto command = command_line(launcher, launcher_args);
            std::vector<wchar_t> mutable_command(command.begin(), command.end());
            mutable_command.push_back(L'\0');
            const auto environment = child_environment(work, executable_path, executable_pathext,
                environment_source);
            PROCESS_INFORMATION info{};
            {
                child_error_mode dialogs;
                if (!CreateProcessW(launcher.c_str(), mutable_command.data(), nullptr, nullptr,
                    TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                    const_cast<wchar_t*>(environment.data()), cwd.c_str(),
                    &startup.info.StartupInfo, &info)) fail("CreateProcessW(native terminal launcher)", launcher);
            }
            handle process(info.hProcess), thread(info.hThread);
            output.started = true;
            // The launcher owns its inherited pipe ends; only the host keeps
            // the write/read halves. Do not leak any of them to the PSEC child.
            request_read = handle{};
            result_write = handle{};
            for (unsigned i = 0; i < 3; ++i) stdio->handles[i] = handle{};
            console.announce(info.dwProcessId);
            send_frame(request_write.get(), specification, maximum_request_bytes);
            request_write = handle{};

            io_stop stop(stop_token);
            const HANDLE waits[]{process.get(), stop.event.get(), io_failure ? io_failure : stop.event.get()};
            const DWORD waited = WaitForMultipleObjects(io_failure ? 3 : 2, waits, FALSE, MAXDWORD);
            if (waited != WAIT_OBJECT_0) {
                const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
                output.native_error = code;
                output.error = native_error("WaitForMultipleObjects(native terminal launcher)", code,
                    waited == WAIT_FAILED ? "win32" : "wait_status");
                if (stop_token.stop_requested()) output.error->type = "cancelled";
                output.error->data.push_back({{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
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
            if (status_read && transferred == sizeof(size) && size && size <= maximum_result_bytes) {
                std::string bytes(size, '\0');
                read_all(result_read.get(), bytes.data(), bytes.size(), "ReadFile(native terminal launcher status)");
                auto reported = nlohmann::json::parse(bytes);
                if (!reported.at("error").is_null()) output.error = reported.at("error").get<Error>();
                output.exit_code = reported.at("exit_code").get<std::uint32_t>();
            } else if (output.exit_code) {
                output.error = Error{"account_sandbox", "process", "process_exit", "Native terminal launcher exited without status",
                    {{{"exit_code", output.exit_code}, {"process_id", info.dwProcessId}}}, {}};
                if (!status_read)
                    output.error->causes.push_back(native_error("ReadFile(native terminal launcher status)", status_read_error));
                else
                    output.error->data.push_back({{"transferred", transferred}, {"frame_size", size}});
            }
            if (!output.error && output.exit_code)
                output.error = Error{"account_sandbox", "process", "process_exit", "Child exited nonzero",
                    {{{"exit_code", output.exit_code}}}, {}};
            output.message = output.error ? output.error->message : "Native terminal completed";
            console.finish(output);
            return output;
        } catch (const std::exception& e) {
            auto failed = error_result(e, std::move(output.error));
            failed.started = output.started;
            return failed;
        }
    }
}
