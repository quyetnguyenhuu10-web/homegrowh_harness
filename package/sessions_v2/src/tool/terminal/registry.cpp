#include "registry.h"
#include "scan_command_logs.h"
#include <error/error.shared_leaf.h>
#include <Windows.h>
#include <bcrypt.h>
#include <algorithm>
#include <cctype>
#include <mutex>
#include <sstream>
namespace sessions_v2::detail
{
    namespace
    {
        std::string create_id()
        {
            std::array<unsigned char, 16> bytes{};
            const auto code = BCryptGenRandom(nullptr, bytes.data(), static_cast<ULONG>(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
            if (code < 0) throw ErrorException(Error{"sessions_v2", "BCryptGenRandom", "native_error",
                std::system_category().message(code), {{{"api", "BCryptGenRandom"}, {"code", code}, {"category", "ntstatus"}}}, {}});
            constexpr char digits[] = "0123456789abcdef";
            std::string id = "term-";
            for (const auto byte : bytes) { id.push_back(digits[byte >> 4]); id.push_back(digits[byte & 15]); }
            return id;
        }
    }
    TerminalRegistry::TerminalRegistry(const std::filesystem::path& workspace, const RuntimeRequirements& runtime,
        std::uint32_t timeout_ms,
        std::function<void(const std::string&, std::uint64_t, std::string_view, bool)> live_output,
        const std::filesystem::path& conversation_db_path)
        : workspace_(workspace), conversation_db_path_(conversation_db_path),
          runtime_(runtime), timeout_ms_(timeout_ms),
          live_output_(std::move(live_output)) {}
    TerminalRegistry::~TerminalRegistry()
    {
        // Last-resort cleanup when the owner exits without an explicit
        // terminal_shutdown. Normal Host shutdown calls shutdown() first.
        try { shutdown(); } catch (...) {}
    }
    void TerminalRegistry::shutdown()
    {
        std::vector<Error> failures;
        for (auto& [id, terminal] : terminals_) {
            try {
                for (auto& [command_id, process] : terminal.commands) {
                    if (process->status().at("running").get<bool>())
                        process->kill(timeout_ms_ == (std::numeric_limits<std::uint32_t>::max)()
                            ? 10000u : (std::min)(timeout_ms_, 10000u));
                }
                if (!terminal.commands.empty()) terminal.commands.begin()->second->cleanup_logs();
            } catch (...) {
                auto cause = exception_error("terminal_shutdown", std::current_exception());
                cause.data.push_back({{"terminalId", id}});
                failures.push_back(std::move(cause));
            }
        }
        owner_close_.request_stop();
        // Join all command workers after their PSEC Jobs have terminated.
        terminals_.clear();
        if (!failures.empty())
            throw ErrorException(Error{"sessions_v2", "terminal_shutdown", "cleanup_error",
                "Some conversation terminals or their log directories could not be cleaned",
                {}, std::move(failures)});
    }
    std::vector<std::string> TerminalRegistry::policy_mismatches(
        const std::filesystem::path& workspace, const RuntimeRequirements& runtime) const
    {
        std::vector<std::string> fields;
        if (workspace_ != workspace) fields.emplace_back("workspace");
        if (runtime_.runtime_path != runtime.runtime_path) fields.emplace_back("runtime_path");
        if (runtime_.tool_runtime_executable != runtime.tool_runtime_executable)
            fields.emplace_back("tool_runtime_executable");
        if (runtime_.tool_runtime_arguments != runtime.tool_runtime_arguments)
            fields.emplace_back("tool_runtime_arguments");
        if (runtime_.terminal_runtime.path != runtime.terminal_runtime.path
            || runtime_.terminal_runtime.arguments != runtime.terminal_runtime.arguments)
            fields.emplace_back("terminal_runtime_executable");
        if (runtime_.terminal_launcher_executable != runtime.terminal_launcher_executable)
            fields.emplace_back("native_terminal_launcher_executable");
        if (runtime_.read_execute_roots != runtime.read_execute_roots)
            fields.emplace_back("read_execute_roots");
        // Network access is checked independently for each request; the
        // existing sandbox retains the policy it had when created.
        return fields;
    }
    std::shared_ptr<TerminalRegistry> acquire_terminal_registry(
        const std::string& owner_id, const std::filesystem::path& workspace,
        const RuntimeRequirements& runtime, std::uint32_t timeout,
        const std::filesystem::path& conversation_db_path)
    {
        // SESSION_V2_TERMINAL_NOTE(2026-10-12): Native owner store spans
        // sessions only within THIS live session_runtime_v2.exe. The plugin
        // must reuse that executable across Sends; restarting it loses the
        // registry and its terminalId lookup. Never key by workspace alone:
        // separate conversations using the same repo must not share terminals.
        if (owner_id.empty())
            return std::make_shared<TerminalRegistry>(workspace, runtime, timeout,
                std::function<void(const std::string&, std::uint64_t, std::string_view, bool)>{}, conversation_db_path);
        static std::mutex mutex;
        static std::map<std::string, std::shared_ptr<TerminalRegistry>> owners;
        std::lock_guard lock(mutex);
        if (const auto found = owners.find(owner_id); found != owners.end()) {
            if (!found->second->policy_mismatches(workspace, runtime).empty()
                || !found->second->owns_conversation_path(conversation_db_path))
                throw ErrorException(Error{"sessions_v2", "terminal_owner", "permission_denied",
                    "A conversation terminal owner cannot change workspace or native filesystem policy",
                    {{{"terminal_owner_id", owner_id}}}, {}});
            return found->second;
        }
        auto created = std::make_shared<TerminalRegistry>(workspace, runtime, timeout,
            std::function<void(const std::string&, std::uint64_t, std::string_view, bool)>{}, conversation_db_path);
        owners.emplace(owner_id, created);
        return created;
    }
    nlohmann::json TerminalRegistry::spawn_command(const std::string& terminal_id,
        TerminalOwner& owner, const std::string& command)
    {
        if (command.empty()) throw ErrorException(Error{"sessions_v2", "terminal_command", "validation_error",
            "Command must not be empty", {{{"terminalId", terminal_id}}}, {}});
        auto args = owner.arguments;
        std::string executable = owner.executable.filename().string();
        std::transform(executable.begin(), executable.end(), executable.begin(),
            [](unsigned char ch) { return static_cast<char>(std::tolower(ch)); });
        const auto shell = owner.shell;
        if (shell == "cmd" || executable == "cmd.exe") {
            args.emplace_back("/C");
            args.push_back("chcp 65001>nul & set PYTHONIOENCODING=utf-8 & set PYTHONUTF8=1 & " + command);
        } else if (shell == "pwsh" || shell == "powershell" || executable == "pwsh.exe"
            || executable == "powershell.exe") {
            args.emplace_back("-NonInteractive");
            args.emplace_back("-Command");
            args.push_back("[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); "
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
                "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
                "$env:PYTHONIOENCODING = 'utf-8'; $env:PYTHONUTF8 = '1'; " + command);
        } else if (shell == "bash" || shell == "sh" || executable == "bash.exe" || executable == "sh.exe") {
            args.emplace_back("-c");
            args.push_back(command);
        } else {
            throw ErrorException(Error{"sessions_v2", "terminal_command", "validation_error",
                "Per-command terminal requires a recognized shell", {{{"shell", shell}, {"executable", executable}}}, {}});
        }
        auto request = process_request(workspace_, runtime_, owner.executable, owner.working_directory, args);
        request.network = owner.network;
        request.terminal.emplace();
        request.terminal->size = owner.size;
        const auto command_id = owner.latest + 1;
        auto worker = std::make_unique<TerminalProcess>(std::string(terminal_id), std::move(request),
            owner_close_.get_token(), live_output_,
            conversation_db_path_.empty() ? std::filesystem::path{} :
                conversation_db_path_ / "terminal_logs" / terminal_id, command_id, command);
        worker->await_start(timeout_ms_);
        auto result = worker->status();
        owner.commands.emplace(command_id, std::move(worker));
        owner.latest = command_id;
        return result;
    }

    nlohmann::json TerminalRegistry::terminal_status(const std::string& id, const TerminalOwner& owner) const
    {
        if (!owner.latest) throw ErrorException(Error{"sessions_v2", "terminal_status", "state_error",
            "Terminal has no commands", {{{"terminalId", id}}}, {}});
        auto* active = owner.commands.at(owner.latest).get();
        std::size_t running = 0;
        for (const auto& [command_id, worker] : owner.commands)
            if (worker->status().at("running").get<bool>()) {
                ++running;
                active = worker.get();
            }
        auto result = active->status();
        result["latestCommandId"] = owner.latest;
        result["runningCommands"] = running;
        result["running"] = running > 0;
        if (running > 0 && result.at("status") == "exited") result["status"] = "running";
        if (owner.killed) {
            result["killed"] = true;
            result["running"] = false;
            result["status"] = "killed";
        }
        return result;
    }

    nlohmann::json TerminalRegistry::run(const nlohmann::json& plan,
        account_sandbox::network_access network)
    {
        TerminalOwner owner;
        owner.executable = std::filesystem::u8path(plan.at("executable").get<std::string>());
        owner.working_directory = std::filesystem::u8path(plan.at("working_directory").get<std::string>());
        owner.arguments = plan.at("arguments").get<std::vector<std::string>>();
        owner.shell = plan.value("shell", std::string{});
        owner.size = {plan.at("columns").get<std::uint16_t>(), plan.at("rows").get<std::uint16_t>()};
        owner.network = network;
        auto id = create_id();
        auto result = spawn_command(id, owner, plan.at("command").get<std::string>());
        result["action"] = "run";
        terminals_.emplace(std::move(id), std::move(owner));
        return result;
    }
    nlohmann::json TerminalRegistry::list() const
    {
        nlohmann::json entries = nlohmann::json::array();
        // Scoped by trusted conversation owner; include exited terminals
        // whose retained output/status may still be accessed.
        for (const auto& [id, terminal] : terminals_)
        {
            const auto status = terminal_status(id, terminal);
            entries.push_back({
                {"terminalId", id},
                {"pid", status.at("pid")},
                {"running", status.at("running")},
                {"status", status.at("status")}
            });
        }
        return {{"terminals", std::move(entries)}};
    }
    nlohmann::json TerminalRegistry::manager(const std::string& terminal_id) const
    {
        // Model chooses only terminalId. The current conversation directory
        // comes from trusted Session configuration, never a model path.
        if (!terminals_.contains(terminal_id))
            throw ErrorException(Error{"sessions_v2", "terminal_manager", "validation_error",
                "Terminal is not owned by this conversation", {{{"terminalId", terminal_id}}}, {}});
        auto directory = conversation_db_path_ / "terminal_logs" / terminal_id;
        const auto commands = scan_command_logs(directory);
        std::ostringstream text;
        text << "terminalId: " << terminal_id << '\n'
             << "commands: " << commands.size() << '\n';
        for (const auto& entry : commands) {
            text << "\ncommandId: " << entry.at("commandId").get<std::string>() << '\n'
                 << "command: " << entry.at("command").get<std::string>() << '\n'
                 << "status: " << entry.at("status").get<std::string>() << '\n'
                 << "finish reason: ";
            if (entry.at("finishReason").is_null()) text << "null";
            else text << entry.at("finishReason").get<std::string>();
            text << "\nlogPath: " << entry.at("logPath").get<std::string>() << '\n';
        }
        // The existing read/Shell tool-result rule unwraps a successful
        // {title, metadata, output} value to raw model text. Keep commands
        // structured in the transport/event copy for UI consumers.
        return {{"terminalId", terminal_id}, {"commands", commands},
            {"title", terminal_id}, {"metadata", {{"count", commands.size()}}},
            {"output", text.str()}};
    }
    nlohmann::json TerminalRegistry::execute(const nlohmann::json& plan,
        std::stop_token request_stop, account_sandbox::network_access network)
    {
        if (request_stop.stop_requested() || owner_close_.stop_requested()) throw ErrorException(Error{"sessions_v2", "terminal_control", "cancelled",
            "Session cancellation was requested", {}, {}});
        const auto operation = plan.at("operation").get<std::string>();
        if (operation == "terminal_list") return list();
        if (operation == "terminal_run") return run(plan, network);
        if (operation == "terminal_manager") return manager(plan.at("terminalId").get<std::string>());
        if (operation != "terminal_command") throw ErrorException(Error{"sessions_v2", "terminal_control", "protocol_error",
            "Unknown terminal plan operation", {{{"operation", operation}}}, {}});
        const auto id = plan.at("terminalId").get<std::string>();
        const auto action = plan.at("action").get<std::string>();
        const auto found = terminals_.find(id);
        if (found == terminals_.end()) throw ErrorException(Error{"sessions_v2", "terminal_control", "validation_error",
            "Terminal is not owned by this conversation runtime", {{{"terminalId", id}}}, {}});
        auto& owner = found->second;
        if (action == "write") {
            if (owner.killed || owner.closed)
                throw ErrorException(Error{"sessions_v2", "terminal_write", "state_error",
                    "Terminal has been closed", {{{"terminalId", id}}}, {}});
            if (plan.value("stopBefore", true)) {
                for (auto& [command_id, worker] : owner.commands)
                    if (worker->status().at("running").get<bool>()) worker->kill(timeout_ms_, true);
            }
            auto response = spawn_command(id, owner, plan.at("command").get<std::string>());
            // Logs and DB chunks own completed history. Do not retain every
            // finished Job Object/thread for the lifetime of the conversation.
            for (auto iterator = owner.commands.begin(); iterator != owner.commands.end();) {
                if (iterator->first != owner.latest
                    && !iterator->second->status().at("running").get<bool>())
                    iterator = owner.commands.erase(iterator);
                else ++iterator;
            }
            response["action"] = action;
            return response;
        }
        else if (action == "input") {
            const auto& raw = plan.at("bytes");
            if (!raw.is_array() || raw.empty())
                throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
                    "Raw input must be a nonempty numeric byte array",
                    {{{"terminalId", id}}}, {}});
            for (const auto& value : raw)
                if (!value.is_number_integer() || value.get<std::int64_t>() < 0
                    || value.get<std::int64_t>() > 255)
                    throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
                        "Raw input contains a non-byte value", {{{"terminalId", id}}}, {}});
            const auto binary = raw.get<std::vector<std::uint8_t>>();
            auto* active = owner.commands.at(owner.latest).get();
            for (const auto& [command_id, worker] : owner.commands)
                if (worker->status().at("running").get<bool>()) active = worker.get();
            active->write_raw(std::string(binary.begin(), binary.end()));
        }
        else if (action == "resize") {
            owner.size = {plan.at("columns").get<std::uint16_t>(), plan.at("rows").get<std::uint16_t>()};
            for (auto& [command_id, worker] : owner.commands)
                if (worker->status().at("running").get<bool>()) worker->resize(owner.size, timeout_ms_);
        }
        else if (action == "kill") {
            for (auto& [command_id, worker] : owner.commands)
                if (worker->status().at("running").get<bool>()) worker->kill(timeout_ms_);
            if (!owner.commands.empty()) owner.commands.begin()->second->cleanup_logs();
            owner.killed = true;
        }
        else if (action == "close") {
            owner.closed = true;
            for (auto& [command_id, worker] : owner.commands)
                if (worker->status().at("running").get<bool>()) worker->close_input();
        }
        else if (action != "status") throw ErrorException(Error{"sessions_v2", "terminal_control", "protocol_error",
            "Unknown terminal action", {{{"action", action}}}, {}});
        auto value = terminal_status(id, owner);
        value["action"] = action;
        if (action == "kill") { value["killed"] = true; value["running"] = false; value["status"] = "killed"; }
        return value;
    }
    void TerminalRegistry::finish(nlohmann::json& packet, std::stop_token request_stop,
        account_sandbox::network_access network)
    {
        const auto name = packet.at("tool_call").at("function").at("name").get<std::string>();
        if (name != "TerminalRun" && name != "TerminalWrite" && name != "TerminalManager" && name != "TerminalList"
            && name != "TerminalStatus" && name != "TerminalKill" && name != "TerminalClose") return;
        auto& message = packet.at("result");
        auto body = nlohmann::json::parse(message.at("content").get<std::string>());
        auto& item = body.at("results").at(0);
        if (item.at("ok").get<bool>()) {
            try { item = {{"ok", true}, {"value", execute(item.at("value"), request_stop, network)}, {"error", nullptr}}; }
            catch (...) { item = {{"ok", false}, {"value", nullptr}, {"error", exception_error("terminal_control", std::current_exception())}}; }
        }
        message["content"] = body.dump();
    }
}
