#include "registry.h"
#include "result_text.h"
#include "scan_command_logs.h"
#include <error/error.shared_leaf.h>
#include <Windows.h>
#include <bcrypt.h>
#include <algorithm>
#include <charconv>
#include <cctype>
#include <mutex>
#include <set>
#include <sstream>
namespace sessions_v2::detail
{
    namespace
    {
        // Passing raw PowerShell commands in -Command can trigger Windows
        // process protection before PowerShell starts. Keep the script out
        // of the process command line in non-PTY mode. The encoded argument
        // is UTF-16LE, as required by PowerShell's -EncodedCommand option.
        std::string encoded_powershell(std::string_view script)
        {
            constexpr char alphabet[] =
                "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            const auto utf16 = wide(script);
            std::string bytes;
            bytes.reserve(utf16.size() * 2);
            for (const auto codepoint : utf16) {
                bytes.push_back(static_cast<char>(codepoint & 0xff));
                bytes.push_back(static_cast<char>((codepoint >> 8) & 0xff));
            }
            std::string encoded;
            encoded.reserve(((bytes.size() + 2) / 3) * 4);
            for (std::size_t i = 0; i < bytes.size(); i += 3) {
                const auto a = static_cast<unsigned char>(bytes[i]);
                const auto b = i + 1 < bytes.size()
                    ? static_cast<unsigned char>(bytes[i + 1]) : 0;
                const auto c = i + 2 < bytes.size()
                    ? static_cast<unsigned char>(bytes[i + 2]) : 0;
                encoded.push_back(alphabet[a >> 2]);
                encoded.push_back(alphabet[((a & 3) << 4) | (b >> 4)]);
                encoded.push_back(i + 1 < bytes.size()
                    ? alphabet[((b & 15) << 2) | (c >> 6)] : '=');
                encoded.push_back(i + 2 < bytes.size() ? alphabet[c & 63] : '=');
            }
            if (encoded.size() > 28000)
                throw ErrorException(Error{"sessions_v2", "terminal_command", "validation_error",
                    "PowerShell command exceeds native process command-line limit",
                    {{{"command_bytes", script.size()}}}, {}});
            return encoded;
        }
        void update_command_state(nlohmann::json& state, const nlohmann::json& status)
        {
            const auto native = status.at("status").get<std::string>();
            const auto exit = status.at("exitCode");
            const bool running = native == "running" || native == "starting" || native == "terminating";
            state["status"] = running ? "running" : native == "killed" ? "killed"
                : native == "failed" || (!exit.is_null() && exit != 0) ? "failed" : "completed";
            // Native TerminalProcess::done_ and the runner exit status, not
            // the on-disk log header, are the authority for command state.
            // Retain this snapshot when a completed native worker is pruned.
            state["nativeStatus"] = native;
            state["running"] = running;
            state["commandStatus"] = running ? "running" : "completed";
            state["exitCode"] = exit;
            state["finishReason"] = status.at("finishReason");
        }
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
            const auto script = "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); "
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
                "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
                "$env:PYTHONIOENCODING = 'utf-8'; $env:PYTHONUTF8 = '1'; " + command;
            args.emplace_back(owner.pty ? "-Command" : "-EncodedCommand");
            args.push_back(owner.pty ? script : encoded_powershell(script));
        } else if (shell == "bash" || shell == "sh" || executable == "bash.exe" || executable == "sh.exe") {
            args.emplace_back("-c");
            args.push_back(command);
        } else {
            throw ErrorException(Error{"sessions_v2", "terminal_command", "validation_error",
                "Per-command terminal requires a recognized shell", {{{"shell", shell}, {"executable", executable}}}, {}});
        }
        auto request = process_request(workspace_, runtime_, owner.executable, owner.working_directory, args);
        request.network = owner.network;
        request.host_loopback = owner.host_loopback;
        request.terminal.emplace();
        request.terminal->size = owner.pty ? owner.size : account_sandbox::terminal_size{0, 0};
        const auto command_id = owner.latest + 1;
        auto worker = std::make_unique<TerminalProcess>(std::string(terminal_id), std::move(request),
            owner_close_.get_token(), live_output_,
            conversation_db_path_.empty() ? std::filesystem::path{} :
                conversation_db_path_ / "terminal_logs" / terminal_id, command_id, command);
        worker->await_start(timeout_ms_);
        auto result = worker->status();
        nlohmann::json state{{"terminalId", terminal_id}, {"commandId", std::to_string(command_id)},
            {"command", command}, {"pid", result.value("pid", 0u)},
            {"logPath", result.value("logPath", std::string{})}};
        update_command_state(state, result);
        owner.command_states.emplace(command_id, std::move(state));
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
        account_sandbox::network_access network, bool host_loopback, std::stop_token request_stop)
    {
        // One execution contract for both a new owner and an existing owner.
        // Validate the whole batch before mutating the registry or launching jobs.
        if (plan.contains("command") || plan.contains("stopBefore")
            || !plan.contains("commands") || !plan.at("commands").is_array()
            || plan.at("commands").empty() || plan.at("commands").size() > 32)
            throw ErrorException(Error{"sessions_v2", "terminal_run", "validation_error",
                "TerminalRun requires an array of 1 to 32 commands", {}, {}});
        const auto& commands = plan.at("commands");
        for (std::size_t index = 0; index < commands.size(); ++index)
            if (!commands.at(index).is_string()
                || commands.at(index).get_ref<const std::string&>().empty()
                || commands.at(index).get_ref<const std::string&>().find('\0') != std::string::npos)
                throw ErrorException(Error{"sessions_v2", "terminal_run", "validation_error",
                    "Invalid command in batch", {{{"index", index}}}, {}});

        std::string id;
        if (plan.contains("terminalId")) {
            id = plan.at("terminalId").get<std::string>();
            if (!terminals_.contains(id))
                throw ErrorException(Error{"sessions_v2", "terminal_run", "permission_denied",
                    "Terminal is not owned by this conversation", {{{"terminalId", id}}}, {}});
            if (plan.contains("executable") || plan.contains("arguments") || plan.contains("shell")
                || plan.contains("working_directory") || plan.contains("pty")
                || plan.contains("columns") || plan.contains("rows"))
                throw ErrorException(Error{"sessions_v2", "terminal_run", "validation_error",
                    "Existing terminal configuration is immutable", {{{"terminalId", id}}}, {}});
        } else {
            TerminalOwner owner;
            owner.executable = std::filesystem::u8path(plan.at("executable").get<std::string>());
            owner.working_directory = std::filesystem::u8path(plan.at("working_directory").get<std::string>());
            owner.arguments = plan.at("arguments").get<std::vector<std::string>>();
            owner.shell = plan.value("shell", std::string{});
            owner.pty = plan.value("pty", true);
            owner.size = {plan.at("columns").get<std::uint16_t>(), plan.at("rows").get<std::uint16_t>()};
            owner.network = network;
            owner.host_loopback = host_loopback;
            id = create_id();
            terminals_.emplace(id, std::move(owner));
        }
        auto& owner = terminals_.at(id);
        if (owner.killed || owner.closed)
            throw ErrorException(Error{"sessions_v2", "terminal_run", "state_error",
                "Terminal has been closed", {{{"terminalId", id}}}, {}});

        // Preserve native process, commandId and Job/stream identity for every
        // child. No implicit stopBefore, regardless of how this terminal is reused.
        for (auto iterator = owner.commands.begin(); iterator != owner.commands.end();) {
            if (iterator->first != owner.latest
                && !iterator->second->status().at("running").get<bool>()) {
                update_command_state(owner.command_states.at(iterator->first), iterator->second->status());
                iterator = owner.commands.erase(iterator);
            } else ++iterator;
        }
        nlohmann::json entries = nlohmann::json::array();
        std::size_t started = 0, failed = 0;
        bool running = false;
        for (std::size_t index = 0; index < commands.size(); ++index) {
            const auto command = commands.at(index).get<std::string>();
            try {
                auto entry = spawn_command(id, owner, command);
                entry["index"] = index;
                entry["command"] = command;
                running = running || entry.value("running", false);
                ++started;
                entries.push_back(std::move(entry));
            } catch (...) {
                ++failed;
                entries.push_back({{"index", index}, {"command", command},
                    {"terminalId", id}, {"status", "failed"}, {"running", false},
                    {"error", exception_error("terminal_run_batch", std::current_exception())}});
            }
        }
        return {{"terminalId", id}, {"pty", owner.pty}, {"batch", true},
            {"action", "run"}, {"commands", std::move(entries)},
            {"requested", commands.size()}, {"started", started}, {"failed", failed},
            {"running", running}, {"status", running ? "running" : failed ? "failed" : "completed"}};
    }
    nlohmann::json TerminalRegistry::snapshot()
    {
        auto entries = nlohmann::json::array();
        for (auto& [id, terminal] : terminals_) {
            for (const auto& [command_id, worker] : terminal.commands)
                update_command_state(terminal.command_states.at(command_id), worker->status());
            for (const auto& [command_id, state] : terminal.command_states) entries.push_back(state);
        }
        return entries;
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
        const auto owner_it = terminals_.find(terminal_id);
        if (owner_it == terminals_.end())
            throw ErrorException(Error{"sessions_v2", "terminal_manager", "validation_error",
                "Terminal is not owned by this conversation", {{{"terminalId", terminal_id}}}, {}});
        const auto& owner = owner_it->second;
        auto directory = conversation_db_path_ / "terminal_logs" / terminal_id;
        auto commands = scan_command_logs(directory);
        for (auto& entry : commands) {
            entry["terminalId"] = terminal_id;
            const auto& text_id = entry.at("commandId").get_ref<const std::string&>();
            std::uint64_t command_id = 0;
            const auto parsed = std::from_chars(text_id.data(), text_id.data() + text_id.size(), command_id);
            if (parsed.ec != std::errc{} || parsed.ptr != text_id.data() + text_id.size()
                || command_id == 0 || !owner.command_states.contains(command_id))
                throw ErrorException(Error{"sessions_v2", "terminal_manager", "state_error",
                    "Command log has no matching native command owner",
                    {{{"terminalId", terminal_id}, {"commandId", text_id}}}, {}});
            // Read an atomic native snapshot for live processes. For pruned
            // processes, the retained snapshot was captured immediately before
            // their native worker was released, *after* confirmed completion.
            auto native = owner.command_states.at(command_id);
            if (const auto active = owner.commands.find(command_id); active != owner.commands.end())
                update_command_state(native, active->second->status());
            const bool running = native.at("running").get<bool>();
            entry["status"] = native.at("status");
            entry["nativeStatus"] = native.at("nativeStatus");
            entry["running"] = running;
            entry["commandStatus"] = native.at("commandStatus");
            entry["exitCode"] = native.at("exitCode");
            // Neither completion nor Ctrl+C can be inferred from a log
            // header, including an early/stale/externally modified header.
            entry["finishReason"] = native.at("finishReason");
        }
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
            text << "native status: " << entry.at("nativeStatus").get<std::string>() << '\n'
                 << "exit code: ";
            if (entry.at("exitCode").is_null()) text << "null";
            else text << entry.at("exitCode").get<int>();
            text << '\n';
        }
        // The existing read/Shell tool-result rule unwraps a successful
        // {title, metadata, output} value to raw model text. Keep commands
        // structured in the transport/event copy for UI consumers.
        return {{"terminalId", terminal_id}, {"commands", commands},
            {"title", terminal_id}, {"metadata", {{"count", commands.size()}}},
            {"output", text.str()}};
    }
    nlohmann::json TerminalRegistry::manager(const nlohmann::json& selection) const
    {
        const bool single = selection.contains("terminalId");
        const bool multiple = selection.contains("terminalIds");
        if (single && multiple)
            throw ErrorException(Error{"sessions_v2", "terminal_manager", "validation_error",
                "Provide terminalId or terminalIds, not both", {}, {}});
        if (single) {
            if (!selection.at("terminalId").is_string())
                throw ErrorException(Error{"sessions_v2", "terminal_manager", "validation_error",
                    "terminalId must be a string", {}, {}});
            return manager(selection.at("terminalId").get<std::string>());
        }
        nlohmann::json ids = nlohmann::json::array();
        if (multiple) {
            const auto& chosen = selection.at("terminalIds");
            if (!chosen.is_array() || chosen.empty() || chosen.size() > 64)
                throw ErrorException(Error{"sessions_v2", "terminal_manager", "validation_error",
                    "terminalIds must contain 1 to 64 unique IDs", {}, {}});
            std::set<std::string> distinct;
            for (const auto& id : chosen) {
                if (!id.is_string() || !distinct.insert(id.get<std::string>()).second)
                    throw ErrorException(Error{"sessions_v2", "terminal_manager", "validation_error",
                        "Invalid or duplicate terminal ID", {}, {}});
                ids.push_back(id);
            }
        } else for (const auto& [id, owner] : terminals_) ids.push_back(id);
        // Fail the entire request if ANY ID is foreign, before reading any
        // command. Never leak the presence or contents of another owner.
        for (const auto& id : ids)
            if (!terminals_.contains(id.get<std::string>()))
                throw ErrorException(Error{"sessions_v2", "terminal_manager", "validation_error",
                    "Terminal is not owned by this conversation",
                    {{{"terminalId", id}}}, {}});

        auto groups = nlohmann::json::array();
        auto commands = nlohmann::json::array();
        std::ostringstream text;
        text << "terminals: " << ids.size() << '\n';
        for (const auto& id : ids) {
            auto entry = manager(id.get<std::string>());
            for (const auto& command : entry.at("commands")) commands.push_back(command);
            groups.push_back({{"terminalId", id}, {"commands", std::move(entry.at("commands"))}});
            text << '\n' << entry.at("output").get<std::string>();
        }
        const auto total = commands.size();
        return {{"terminalIds", std::move(ids)}, {"terminals", std::move(groups)},
            {"commands", std::move(commands)}, {"title", "TerminalManager"},
            {"metadata", {{"count", total}, {"scope", multiple ? "selected" : "all"}}},
            {"output", text.str()}};
    }
    nlohmann::json TerminalRegistry::execute(const nlohmann::json& plan,
        std::stop_token request_stop, account_sandbox::network_access network, bool host_loopback)
    {
        if (request_stop.stop_requested() || owner_close_.stop_requested()) throw ErrorException(Error{"sessions_v2", "terminal_control", "cancelled",
            "Session cancellation was requested", {}, {}});
        const auto operation = plan.at("operation").get<std::string>();
        if (operation == "terminal_command_status" || operation == "terminal_command_await") {
            const auto& id = plan.at("terminalId").get_ref<const std::string&>();
            const auto command_id = plan.at("commandId").get<std::uint64_t>();
            const auto terminal = terminals_.find(id);
            if (terminal == terminals_.end()
                || !terminal->second.command_states.contains(command_id))
                throw ErrorException(Error{"sessions_v2", operation, "state_error",
                    "Command is no longer owned by this terminal", {{{"terminalId", id},
                    {"commandId", command_id}}}, {}});
            const auto worker = terminal->second.commands.find(command_id);
            if (worker != terminal->second.commands.end()) {
                if (operation == "terminal_command_await")
                    return worker->second->await_result(plan.at("wait_ms").get<std::uint32_t>(), request_stop);
                return worker->second->status();
            }
            // Legacy pruning releases completed native Job Objects without
            // releasing their commandId. A subsequent overlapping batch must
            // still resolve this ID deterministically to its retained RAM
            // metadata, instead of treating it as a different command/loss.
            auto retained = terminal->second.command_states.at(command_id);
            retained["commandId"] = command_id;
            retained["running"] = false;
            retained["commandStatus"] = "completed";
            return retained;
        }
        if (operation == "terminal_snapshot") return snapshot();
        if (operation == "terminal_list") return list();
        if (operation == "terminal_run") return run(plan, network, host_loopback, request_stop);
        if (operation == "terminal_manager") return manager(plan);
        if (operation != "terminal_command") throw ErrorException(Error{"sessions_v2", "terminal_control", "protocol_error",
            "Unknown terminal plan operation", {{{"operation", operation}}}, {}});
        const auto id = plan.at("terminalId").get<std::string>();
        const auto action = plan.at("action").get<std::string>();
        const auto found = terminals_.find(id);
        if (found == terminals_.end()) throw ErrorException(Error{"sessions_v2", "terminal_control", "validation_error",
            "Terminal is not owned by this conversation runtime", {{{"terminalId", id}}}, {}});
        auto& owner = found->second;
        if (action == "input") {
            if (owner.killed || owner.closed)
                throw ErrorException(Error{"sessions_v2", "terminal_input", "state_error",
                    "Terminal has been closed", {{{"terminalId", id}}}, {}});
            if (!owner.pty)
                throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
                    "TerminalInput requires a PTY-backed terminal", {{{"terminalId", id}}}, {}});
            if (!plan.contains("commandId") || !plan.at("commandId").is_number_integer()
                || plan.at("commandId").get<std::int64_t>() <= 0)
                throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
                    "TerminalInput requires a positive commandId", {{{"terminalId", id}}}, {}});
            const auto command_id = plan.at("commandId").get<std::uint64_t>();
            const auto exact = owner.commands.find(command_id);
            if (exact == owner.commands.end())
                throw ErrorException(Error{"sessions_v2", "terminal_input", "state_error",
                    "Command is no longer accepting input", {{{"terminalId", id}, {"commandId", command_id}}}, {}});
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
            // Do not select latest/any-running command: stdin belongs to this
            // exact native process and is acknowledged only when queued.
            exact->second->write_raw(std::string(binary.begin(), binary.end()));
            return {{"terminalId", id}, {"commandId", command_id},
                {"action", "input"}, {"status", "queued"},
                {"queuedBytes", binary.size()}};
        }
        else if (action == "resize") {
            if (!owner.pty)
                throw ErrorException(Error{"sessions_v2", "terminal_resize", "validation_error",
                    "Cannot resize a terminal started with pty=false", {{{"terminalId", id}}}, {}});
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
        if (name != "TerminalRun" && name != "TerminalInput" && name != "TerminalManager" && name != "TerminalList"
            && name != "TerminalStatus" && name != "TerminalKill" && name != "TerminalClose") return;
        auto& message = packet.at("result");
        auto body = nlohmann::json::parse(message.at("content").get<std::string>());
        auto& item = body.at("results").at(0);
        if (item.at("ok").get<bool>()) {
            try {
                auto response = execute(item.at("value"), request_stop, network);
                format_terminal_result_for_model(name, response);
                item = {{"ok", true}, {"value", std::move(response)}, {"error", nullptr}};
            }
            catch (...) { item = {{"ok", false}, {"value", nullptr}, {"error", exception_error("terminal_control", std::current_exception())}}; }
        }
        message["content"] = body.dump();
    }
}
