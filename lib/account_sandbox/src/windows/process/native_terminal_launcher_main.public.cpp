#include "native_terminal_launcher_main.public.h"
#include "command_line.h"
#include "environment.h"
#include "error_mode.shared_leaf.h"
#include "startup.h"
#include "create_psec_process.h"
#include "wait_psec_process.h"
#include "psec_process_exit_code.h"
#include "stdio_io.h"
#include "windows/access/path.h"
#include "windows/policy/specification.h"
#include "windows/policy/native_policy.h"
#include "native_terminal_frame.h"
#include "native_terminal_text.h"
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include <nlohmann/json.hpp>
#include <limits>
#include <string_view>
#include <memory>

namespace account_sandbox::detail
{
namespace
{
constexpr std::uint32_t maximum_request_bytes = 16 * 1024 * 1024;
constexpr std::uint32_t maximum_result_bytes = 65536;

std::filesystem::path parse_path(const nlohmann::json& value)
{
    return std::filesystem::path(wide(value.get<std::string>()));
}
HANDLE inherited_pipe_handle(const wchar_t* text)
{
    if (!text || !*text)
        invalid("Native launcher pipe handle is missing");
    std::size_t end = 0;
    const auto value = std::stoull(text, &end, 10);
    if (end != wcslen(text) || value > (std::numeric_limits<std::uintptr_t>::max)())
        invalid("Invalid native launcher pipe handle");
    auto raw = reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(value));
    DWORD flags = 0;
    if (!GetHandleInformation(raw, &flags))
        fail("GetHandleInformation(native launcher)");
    return raw;
}
} // namespace

int native_terminal_launcher_main(int argc, wchar_t** argv)
{
    if (argc != 4 || std::wstring_view(argv[1]) != L"--native-terminal")
        return 121;
    handle source;
    handle response;
    try
    {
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
        std::vector<std::filesystem::path> reads, writes, carveouts;
        for (const auto& entry : data.at("arguments"))
            args.push_back(wide(entry.get<std::string>()));
        for (const auto& entry : data.at("reads"))
            reads.push_back(parse_path(entry));
        for (const auto& entry : data.at("writes"))
            writes.push_back(parse_path(entry));
        for (const auto& entry : data.at("carveouts"))
            carveouts.push_back(parse_path(entry));
        const auto mode = data.at("environment_source") == "caller_system"
                              ? environment_source::caller_system
                              : environment_source::account_profile;
        const auto scope =
            data.at("scope") == "components" ? inspection_scope::components : inspection_scope::object_only;
        const auto network = static_cast<network_access>(data.value("network", std::uint32_t{0}));
        result result;
        try
        {
            inspected_path inspected(workspace, true, scope);
            const auto& work = inspected.canonical;
            if (work.empty() || !work.is_absolute() || work == work.root_path())
                invalid("Native writable workspace must be an absolute directory below the volume root",
                        work);
            std::vector<std::unique_ptr<inspected_path>> pinned_paths;
            std::vector<std::filesystem::path> grants;
            std::vector<std::filesystem::path> writable;
            for (const auto& selected : reads)
            {
                if (!selected.is_absolute())
                    invalid("Read-only grants must be absolute", selected);
                auto pinned = std::make_unique<inspected_path>(
                    selected, std::filesystem::is_directory(selected), scope);
                if (pinned->canonical == work)
                    invalid("Workspace cannot also be a read-only grant", selected);
                grants.push_back(pinned->canonical);
                pinned_paths.push_back(std::move(pinned));
            }
            for (const auto& selected : carveouts)
            {
                if (!selected.is_absolute())
                    invalid("Read-only carveouts must be absolute", selected);
                auto pinned = std::make_unique<inspected_path>(
                    selected, std::filesystem::is_directory(selected), scope);
                const auto canonical = pinned->canonical;
                if (canonical == work)
                    invalid("Cannot deny writes to the workspace root", selected);
                grants.push_back(canonical);
                pinned_paths.push_back(std::move(pinned));
            }
            for (const auto& selected : writes)
            {
                if (!selected.is_absolute())
                    invalid("Write grants must be absolute", selected);
                auto pinned = std::make_unique<inspected_path>(
                    selected, std::filesystem::is_directory(selected), scope);
                const auto& target = pinned->canonical;
                if (target == target.root_path())
                    invalid("Write grant cannot cover a volume root", selected);
                writable.push_back(target);
                pinned_paths.push_back(std::move(pinned));
            }
            // The trusted Session is the only authority that can ask for
            // this flag. The launcher process is spawned by its resident
            // terminal runtime and receives the request over an inherited
            // private pipe, never via model arguments.
            const bool sandboxed = data.value("sandboxed", true);
            std::unique_ptr<security_environment> policy;
            if (sandboxed)
            {
                const auto specification = filesystem_specification(work, grants, network, writable,
                                                                    data.value("workspace_read_only", false),
                                                                    data.value("host_loopback", false));
                policy = std::make_unique<security_environment>(specification, work);
            }
            const auto& working = cwd.empty() ? work : cwd;
            auto environment = child_environment(work, wide(data.at("path").get<std::string>()),
                                                 wide(data.at("pathext").get<std::string>()), mode);
            auto command = command_line(executable, args);
            std::vector<wchar_t> mutable_command(command.begin(), command.end());
            mutable_command.push_back(L'\0');
            STARTUPINFOW basic{};
            basic.cb = sizeof(basic);
            PROCESS_INFORMATION info{};
            {
                child_error_mode dialogs;
                if (sandboxed)
                {
                    process_startup startup(basic, nullptr, policy->get(), {}, nullptr);
                    info = create_psec_process(executable, mutable_command.data(),
                                               EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                                               true, environment.data(), working, startup.info);
                }
                else
                {
                    if (!CreateProcessW(executable.c_str(), mutable_command.data(), nullptr, nullptr, TRUE,
                                        CREATE_UNICODE_ENVIRONMENT, environment.data(), working.c_str(),
                                        &basic, &info))
                        fail("CreateProcessW(unsandboxed terminal)", executable);
                }
            }
            handle process(info.hProcess), thread(info.hThread);
            result.started = true;
            io_stop stop({});
            const DWORD waited = wait_psec_process(process.get(), stop.event.get(), nullptr, MAXDWORD);
            if (waited != WAIT_OBJECT_0)
            {
                const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
                result.native_error = code;
                result.error = native_error("WaitForMultipleObjects(PSEC child)", code,
                                            waited == WAIT_FAILED ? "win32" : "wait_status");
                result.error->data.push_back(
                    {{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
                result.message = result.error->message;
            }
            else
            {
                result.exit_code = psec_process_exit_code(process.get());
                result.message = "Native filesystem process completed";
                if (result.exit_code)
                {
                    result.error = Error{"account_sandbox",
                                         "process",
                                         "process_exit",
                                         "Child exited nonzero",
                                         {{{"exit_code", result.exit_code}}},
                                         {}};
                    result.message = result.error->message;
                }
            }
        }
        catch (const std::exception& error)
        {
            auto failed = error_result(error, std::move(result.error));
            failed.started = result.started;
            result = std::move(failed);
        }
        const nlohmann::json status{
            {"started", result.started},
            {"exit_code", result.exit_code},
            {"error", result.error ? nlohmann::json(*result.error) : nlohmann::json(nullptr)}};
        send_frame(response.get(), status.dump(), maximum_result_bytes);
        return result.error ? 120 : static_cast<int>(result.exit_code);
    }
    catch (const std::exception& e)
    {
        try
        {
            if (response)
            {
                const auto error = capture_error(e);
                send_frame(response.get(),
                           nlohmann::json{{"started", false}, {"exit_code", 120}, {"error", error}}.dump(),
                           maximum_result_bytes);
            }
        }
        catch (...)
        {
        }
        return 120;
    }
}

} // namespace account_sandbox::detail
