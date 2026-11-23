#include "registry.h"
#include "process.h"
#include <native/tool/process_request.h>
#include <native/tool/wide.shared_leaf.h>
#include "result_text.h"
#include "scan_command_logs.h"
#include "terminal_id.h"
#include <native/error.shared_leaf.h>
#include <Windows.h>
#include <algorithm>
#include <charconv>
#include <cctype>
#include <mutex>
#include <set>
#include <sstream>
namespace tool_dispatcher::native
{
namespace
{
// Passing raw PowerShell commands in -Command can trigger Windows
// process protection before PowerShell starts. Keep the script out
// of the process command line in non-PTY mode. The encoded argument
// is UTF-16LE, as required by PowerShell's -EncodedCommand option.
std::string encoded_powershell(std::string_view script)
{
    constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const auto utf16 = wide(script);
    std::string bytes;
    bytes.reserve(utf16.size() * 2);
    for (const auto codepoint : utf16)
    {
        bytes.push_back(static_cast<char>(codepoint & 0xff));
        bytes.push_back(static_cast<char>((codepoint >> 8) & 0xff));
    }
    std::string encoded;
    encoded.reserve(((bytes.size() + 2) / 3) * 4);
    for (std::size_t i = 0; i < bytes.size(); i += 3)
    {
        const auto a = static_cast<unsigned char>(bytes[i]);
        const auto b = i + 1 < bytes.size() ? static_cast<unsigned char>(bytes[i + 1]) : 0;
        const auto c = i + 2 < bytes.size() ? static_cast<unsigned char>(bytes[i + 2]) : 0;
        encoded.push_back(alphabet[a >> 2]);
        encoded.push_back(alphabet[((a & 3) << 4) | (b >> 4)]);
        encoded.push_back(i + 1 < bytes.size() ? alphabet[((b & 15) << 2) | (c >> 6)] : '=');
        encoded.push_back(i + 2 < bytes.size() ? alphabet[c & 63] : '=');
    }
    if (encoded.size() > 28000)
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_command",
                                   "validation_error",
                                   "PowerShell command exceeds native process command-line limit",
                                   {{{"command_bytes", script.size()}}},
                                   {}});
    return encoded;
}
void update_command_state(nlohmann::json& state, const nlohmann::json& status)
{
    const auto native = status.at("status").get<std::string>();
    const auto exit = status.at("exitCode");
    const bool running = native == "running" || native == "starting" || native == "terminating";
    // ExitCode is data: a nonzero program status is NOT a failed
    // TerminalRun. "failed" means the tool/launcher truly failed.
    state["status"] = running                       ? "running"
                      : native == "killed"          ? "killed"
                      : native == "stopped_by_user" ? "stopped_by_user"
                      : native == "failed"          ? "failed"
                                                    : "completed";
    // Native TerminalProcess::done_ and the runner exit status, not
    // the on-disk log header, are the authority for command state.
    // Retain this snapshot when a completed native worker is pruned.
    state["nativeStatus"] = native;
    state["running"] = running;
    state["commandStatus"] = running ? "running" : "completed";
    state["exitCode"] = exit;
    state["finishReason"] = status.at("finishReason");
    if (status.contains("userMessage"))
        state["userMessage"] = status.at("userMessage");
}
} // namespace
TerminalRegistry::TerminalRegistry(
    EventPortCapabilities port, const std::filesystem::path& workspace, const RuntimeRequirements& runtime, std::uint32_t timeout_ms,
    std::function<void(const std::string&, std::string_view, bool)> live_output,
    const std::filesystem::path& owner_log_directory)
    : port_(port), workspace_(workspace), owner_log_directory_(owner_log_directory), runtime_(runtime),
      timeout_ms_(timeout_ms), live_output_(std::move(live_output))
{
}
TerminalRegistry::~TerminalRegistry()
{
    // Last-resort cleanup when the owner exits without an explicit
    // terminal_shutdown. Normal Host shutdown calls shutdown() first.
    try
    {
        shutdown();
    }
    catch (...)
    {
    }
}
void TerminalRegistry::shutdown()
{
    std::vector<Error> failures;
    for (auto& [id, terminal] : terminals_)
    {
        try
        {
            if (terminal.process)
            {
                if (terminal.process->status().at("running").get<bool>())
                    terminal.process->kill(timeout_ms_ == (std::numeric_limits<std::uint32_t>::max)()
                                               ? 10000u
                                               : (std::min)(timeout_ms_, 10000u));
                terminal.process->cleanup_logs();
            }
        }
        catch (...)
        {
            auto cause = exception_error("terminal_shutdown", std::current_exception());
            cause.data.push_back({{"terminalId", id}});
            failures.push_back(std::move(cause));
        }
    }
    owner_close_.request_stop();
    // Join all command workers after their PSEC Jobs have terminated.
    terminals_.clear();
    if (!failures.empty())
        throw ErrorException(
            Error{"tool_dispatcher",
                  "terminal_shutdown",
                  "cleanup_error",
                  "Some conversation terminals or their log directories could not be cleaned",
                  {},
                  std::move(failures)});
}
std::vector<std::string> TerminalRegistry::policy_mismatches(const std::filesystem::path& workspace,
                                                             const RuntimeRequirements& runtime) const
{
    std::vector<std::string> fields;
    if (workspace_ != workspace)
        fields.emplace_back("workspace");
    if (runtime_.runtime_path != runtime.runtime_path)
        fields.emplace_back("runtime_path");
    if (runtime_.tool_runtime_executable != runtime.tool_runtime_executable)
        fields.emplace_back("tool_runtime_executable");
    if (runtime_.tool_runtime_arguments != runtime.tool_runtime_arguments)
        fields.emplace_back("tool_runtime_arguments");
    if (runtime_.terminal_runtime.path != runtime.terminal_runtime.path ||
        runtime_.terminal_runtime.arguments != runtime.terminal_runtime.arguments)
        fields.emplace_back("terminal_runtime_executable");
    if (runtime_.terminal_launcher_executable != runtime.terminal_launcher_executable)
        fields.emplace_back("native_terminal_launcher_executable");
    if (runtime_.read_execute_roots != runtime.read_execute_roots)
        fields.emplace_back("read_execute_roots");
    // Network access is checked independently for each request; the
    // existing sandbox retains the policy it had when created.
    return fields;
}
std::shared_ptr<TerminalRegistry> acquire_terminal_registry(EventPortCapabilities port, const std::string& owner_id,
                                                            const std::filesystem::path& workspace,
                                                            const RuntimeRequirements& runtime,
                                                            std::uint32_t timeout,
                                                            const std::filesystem::path& owner_log_directory)
{
    // SESSION_V2_TERMINAL_NOTE(2026-10-12): Native owner store spans
    // sessions only within THIS live session_runtime_v2.exe. The plugin
    // must reuse that executable across Sends; restarting it loses the
    // registry and its terminalId lookup. Never key by workspace alone:
    // separate conversations using the same repo must not share terminals.
    if (owner_id.empty())
        return std::make_shared<TerminalRegistry>(
            port, workspace, runtime, timeout, std::function<void(const std::string&, std::string_view, bool)>{},
            owner_log_directory);
    static std::mutex mutex;
    static std::map<std::string, std::shared_ptr<TerminalRegistry>> owners;
    std::lock_guard lock(mutex);
    if (const auto found = owners.find(owner_id); found != owners.end())
    {
        if (!found->second->policy_mismatches(workspace, runtime).empty() ||
            !found->second->owns_log_directory(owner_log_directory))
            throw ErrorException(
                Error{"tool_dispatcher",
                      "terminal_owner",
                      "permission_denied",
                      "A conversation terminal owner cannot change workspace or native filesystem policy",
                      {{{"terminal_owner_id", owner_id}}},
                      {}});
        return found->second;
    }
    auto created = std::make_shared<TerminalRegistry>(
        port, workspace, runtime, timeout, std::function<void(const std::string&, std::string_view, bool)>{},
        owner_log_directory);
    owners.emplace(owner_id, created);
    return created;
}
nlohmann::json TerminalRegistry::spawn_command(const std::string& terminal_id, TerminalOwner& owner,
                                               const std::string& command,
                                               const std::vector<std::filesystem::path>& write_grants)
{
    if (command.empty())
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_command",
                                   "validation_error",
                                   "Command must not be empty",
                                   {{{"terminalId", terminal_id}}},
                                   {}});
    auto args = owner.arguments;
    std::string executable = owner.executable.filename().string();
    std::transform(executable.begin(), executable.end(), executable.begin(),
                   [](unsigned char ch) { return static_cast<char>(std::tolower(ch)); });
    const auto shell = owner.shell;
    if (shell == "cmd" || executable == "cmd.exe")
    {
        args.emplace_back("/C");
        args.push_back("chcp 65001>nul & set PYTHONIOENCODING=utf-8 & set PYTHONUTF8=1 & " + command);
    }
    else if (shell == "pwsh" || shell == "powershell" || executable == "pwsh.exe" ||
             executable == "powershell.exe")
    {
        args.emplace_back("-NonInteractive");
        // PowerShell 7 honors Text for redirected error records produced
        // by -EncodedCommand. Windows PowerShell 5.1 still emits CLIXML
        // for explicit errors; do not destroy those errors as "noise".
        args.emplace_back("-OutputFormat");
        args.emplace_back("Text");
        // Windows PowerShell serializes Write-Progress records as CLIXML
        // on redirected stderr. In one-shot pipe mode that is protocol
        // metadata, not command output: suppress its generation at the
        // PowerShell host instead of regex-stripping arbitrary XML from
        // stdout/stderr (which may be legitimate user data). A PTY keeps
        // progress intact for interactive terminal presentation.
        const auto progress = owner.pty ? "" : "$ProgressPreference = 'SilentlyContinue'; ";
        const auto script = std::string(progress) +
                            "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); "
                            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
                            "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
                            "$env:PYTHONIOENCODING = 'utf-8'; $env:PYTHONUTF8 = '1'; " +
                            command;
        args.emplace_back(owner.pty ? "-Command" : "-EncodedCommand");
        args.push_back(owner.pty ? script : encoded_powershell(script));
    }
    else if (shell == "bash" || shell == "sh" || executable == "bash.exe" || executable == "sh.exe")
    {
        args.emplace_back("-c");
        args.push_back(command);
    }
    else
    {
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_command",
                                   "validation_error",
                                   "Per-command terminal requires a recognized shell",
                                   {{{"shell", shell}, {"executable", executable}}},
                                   {}});
    }
    auto launch_request = process_request(workspace_, runtime_, owner.executable, owner.working_directory, args,
                                          {}, &account_sandbox::configure_filesystem_permissions);
    // The grants are a snapshot for THIS new PSEC process.
    for (const auto& grant : write_grants)
        if (std::find(launch_request.write_paths.begin(), launch_request.write_paths.end(), grant) ==
            launch_request.write_paths.end())
            launch_request.write_paths.push_back(grant);
    launch_request.network = owner.network;
    launch_request.host_loopback = owner.host_loopback;
    launch_request.terminal.emplace();
    launch_request.terminal->size = owner.pty ? owner.size : account_sandbox::terminal_size{0, 0};
    auto worker = std::make_unique<TerminalProcess>(
        port_, std::string(terminal_id), std::move(launch_request), owner_close_.get_token(), live_output_,
        owner_log_directory_.empty() ? std::filesystem::path{}
                                     : owner_log_directory_ / "terminal_logs" / terminal_id,
        command, owner.unrestricted, &account_sandbox::run_native, &account_sandbox::run_unsandboxed);
    worker->await_start(timeout_ms_);
    auto result = worker->status();
    nlohmann::json state{{"terminalId", terminal_id},
                         {"command", command},
                         {"pid", result.value("pid", 0u)},
                         {"logPath", result.value("logPath", std::string{})}};
    update_command_state(state, result);
    owner.command_state = std::move(state);
    owner.process = std::move(worker);
    return result;
}

nlohmann::json TerminalRegistry::terminal_status(const std::string& id, const TerminalOwner& owner) const
{
    if (!owner.process)
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_status",
                                   "state_error",
                                   "Terminal has no native process",
                                   {{{"terminalId", id}}},
                                   {}});
    auto result = owner.process->status();
    result["runningCommands"] = result.value("running", false) ? 1 : 0;
    if (owner.killed)
    {
        result["killed"] = true;
        result["running"] = false;
        result["status"] = "killed";
    }
    return result;
}

nlohmann::json TerminalRegistry::run(const nlohmann::json& plan, account_sandbox::network_access network,
                                     bool host_loopback, std::stop_token request_stop,
                                     const std::vector<std::filesystem::path>& write_grants,
                                     bool trusted_unsandboxed)
{
    // One execution contract for both a new owner and an existing owner.
    // Validate the whole batch before mutating the registry or launching jobs.
    if (plan.contains("command") || plan.contains("stopBefore") || plan.contains("session_write_grants") ||
        plan.contains("write_grants") || plan.contains("terminalId") || plan.contains("commandId") ||
        !plan.contains("commands") || !plan.at("commands").is_array() || plan.at("commands").empty() ||
        plan.at("commands").size() > 32)
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_run",
                                   "validation_error",
                                   "TerminalRun requires an array of 1 to 32 commands",
                                   {},
                                   {}});
    const auto& commands = plan.at("commands");
    if (plan.contains("sandbox") && !plan.at("sandbox").is_boolean())
        throw ErrorException(Error{
            "tool_dispatcher", "terminal_run", "validation_error", "Terminal sandbox must be a boolean", {}, {}});
    const bool unrestricted = !plan.value("sandbox", true);
    if (unrestricted != trusted_unsandboxed)
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_run",
                                   "permission_denied",
                                   "Unsandboxed process requires a trusted single-call grant",
                                   {},
                                   {}});
    for (std::size_t index = 0; index < commands.size(); ++index)
        if (!commands.at(index).is_string() || commands.at(index).get_ref<const std::string&>().empty() ||
            commands.at(index).get_ref<const std::string&>().find('\0') != std::string::npos)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_run",
                                       "validation_error",
                                       "Invalid command in batch",
                                       {{{"index", index}}},
                                       {}});

    // Every command creates a new terminal with a fresh PSEC snapshot.
    // TerminalRun never accepts a previous terminalId as an input.
    TerminalOwner configuration;
    configuration.executable = std::filesystem::u8path(plan.at("executable").get<std::string>());
    configuration.working_directory =
        std::filesystem::u8path(plan.at("working_directory").get<std::string>());
    configuration.arguments = plan.at("arguments").get<std::vector<std::string>>();
    configuration.shell = plan.value("shell", std::string{});
    configuration.pty = plan.value("pty", true);
    configuration.size = {plan.at("columns").get<std::uint16_t>(), plan.at("rows").get<std::uint16_t>()};
    // The current Session's effective permissions apply to each newly
    // created PSEC. An earlier terminal can never acquire these grants.
    configuration.network = network;
    configuration.host_loopback = host_loopback;
    configuration.unrestricted = unrestricted;
    nlohmann::json entries = nlohmann::json::array();
    std::size_t started = 0, failed = 0;
    bool running = false;
    for (std::size_t index = 0; index < commands.size(); ++index)
    {
        const auto command = commands.at(index).get<std::string>();
        const auto id = create_terminal_id();
        try
        {
            TerminalOwner owner;
            owner.executable = configuration.executable;
            owner.working_directory = configuration.working_directory;
            owner.arguments = configuration.arguments;
            owner.shell = configuration.shell;
            owner.pty = configuration.pty;
            owner.size = configuration.size;
            owner.network = configuration.network;
            owner.host_loopback = configuration.host_loopback;
            owner.unrestricted = configuration.unrestricted;
            auto [position, inserted] = terminals_.emplace(id, std::move(owner));
            if (!inserted)
                throw ErrorException(Error{"tool_dispatcher",
                                           "terminal_run",
                                           "state_error",
                                           "Duplicate native terminal identifier",
                                           {{{"terminalId", id}}},
                                           {}});
            auto entry = spawn_command(id, position->second, command, write_grants);
            entry["index"] = index;
            entry["command"] = command;
            running = running || entry.value("running", false);
            ++started;
            entries.push_back(std::move(entry));
        }
        catch (...)
        {
            // Failed launches have no reusable owner; leave the failure in
            // this command's result instead of attaching it to a sibling.
            terminals_.erase(id);
            ++failed;
            entries.push_back({{"index", index},
                               {"command", command},
                               {"terminalId", id},
                               {"status", "failed"},
                               {"running", false},
                               {"error", exception_error("terminal_run_batch", std::current_exception())}});
        }
    }
    nlohmann::json response{{"pty", configuration.pty},
                            {"batch", true},
                            {"action", "run"},
                            {"commands", std::move(entries)},
                            {"requested", commands.size()},
                            {"started", started},
                            {"failed", failed},
                            {"running", running},
                            {"status", running  ? "running"
                                       : failed ? "failed"
                                                : "completed"}};
    // One command retains the historical top-level terminalId. A multi-
    // command batch has no shared terminal: each entry identifies itself.
    if (commands.size() == 1)
        response["terminalId"] = response.at("commands").at(0).at("terminalId");
    return response;
}
nlohmann::json TerminalRegistry::snapshot()
{
    auto entries = nlohmann::json::array();
    for (auto& [id, terminal] : terminals_)
    {
        if (!terminal.process)
            continue;
        update_command_state(terminal.command_state, terminal.process->status());
        entries.push_back(terminal.command_state);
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
        entries.push_back({{"terminalId", id},
                           {"pid", status.at("pid")},
                           {"running", status.at("running")},
                           {"status", status.at("status")}});
    }
    return {{"terminals", std::move(entries)}};
}
nlohmann::json TerminalRegistry::manager(const std::string& terminal_id) const
{
    // Model chooses only terminalId. The current conversation directory
    // comes from trusted Session configuration, never a model path.
    const auto owner_it = terminals_.find(terminal_id);
    if (owner_it == terminals_.end())
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_manager",
                                   "validation_error",
                                   "Terminal is not owned by this conversation",
                                   {{{"terminalId", terminal_id}}},
                                   {}});
    const auto& owner = owner_it->second;
    const auto native_status = terminal_status(terminal_id, owner);
    auto directory = owner_log_directory_ / "terminal_logs" / terminal_id;
    auto commands = scan_command_logs(directory);
    for (auto& entry : commands)
    {
        entry["terminalId"] = terminal_id;
        // A terminal owns exactly one native process and one command log.
        if (!owner.process)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_manager",
                                       "state_error",
                                       "Command log has no matching native command owner",
                                       {{{"terminalId", terminal_id}}},
                                       {}});
        // Every terminal directly owns its one native process. The native
        // completion state, not the log header, is authoritative.
        auto native = owner.command_state;
        update_command_state(native, owner.process->status());
        const bool running = native.at("running").get<bool>();
        entry["status"] = native.at("status");
        entry["nativeStatus"] = native.at("nativeStatus");
        entry["running"] = running;
        entry["commandStatus"] = native.at("commandStatus");
        entry["exitCode"] = native.at("exitCode");
        // Neither completion nor Ctrl+C can be inferred from a log
        // header, including an early/stale/externally modified header.
        entry["finishReason"] = native.at("finishReason");
        if (native.contains("userMessage"))
            entry["userMessage"] = native.at("userMessage");
    }
    std::ostringstream text;
    text << "terminalId: " << terminal_id << '\n'
         << "status: " << native_status.at("status").get<std::string>() << '\n'
         << "running: " << (native_status.value("running", false) ? "true" : "false") << '\n'
         << "commands: " << commands.size() << '\n';
    for (const auto& entry : commands)
    {
        text << "\ncommand: " << entry.at("command").get<std::string>() << '\n'
             << "status: " << entry.at("status").get<std::string>() << '\n'
             << "finish reason: ";
        if (entry.at("finishReason").is_null())
            text << "null";
        else
            text << entry.at("finishReason").get<std::string>();
        text << "\nlogPath: " << entry.at("logPath").get<std::string>() << '\n';
        text << "native status: " << entry.at("nativeStatus").get<std::string>() << '\n' << "exit code: ";
        if (entry.at("exitCode").is_null())
            text << "null";
        else
            text << entry.at("exitCode").get<int>();
        text << '\n';
        if (entry.contains("userMessage"))
            text << "userMessage: " << entry.at("userMessage").get<std::string>() << '\n';
    }
    // The existing read/Shell tool-result rule unwraps a successful
    // {title, metadata, output} value to raw model text. Keep commands
    // structured in the transport/event copy for UI consumers.
    return {{"terminalId", terminal_id},
            {"commands", commands},
            {"status", native_status.at("status")},
            {"running", native_status.at("running")},
            {"exitCode", native_status.at("exitCode")},
            // TerminalKill deliberately removes its log directory. Preserve
            // native null rather than converting it to an invalid string.
            {"logPath", native_status.at("logPath")},
            {"title", terminal_id},
            {"metadata", {{"count", commands.size()}}},
            {"output", text.str()}};
}
nlohmann::json TerminalRegistry::manager(const nlohmann::json& selection) const
{
    const bool single = selection.contains("terminalId");
    const bool multiple = selection.contains("terminalIds");
    if (single && multiple)
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_manager",
                                   "validation_error",
                                   "Provide terminalId or terminalIds, not both",
                                   {},
                                   {}});
    if (single)
    {
        if (!selection.at("terminalId").is_string())
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_manager",
                                       "validation_error",
                                       "terminalId must be a string",
                                       {},
                                       {}});
        return manager(selection.at("terminalId").get<std::string>());
    }
    nlohmann::json ids = nlohmann::json::array();
    if (multiple)
    {
        const auto& chosen = selection.at("terminalIds");
        if (!chosen.is_array() || chosen.empty() || chosen.size() > 64)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_manager",
                                       "validation_error",
                                       "terminalIds must contain 1 to 64 unique IDs",
                                       {},
                                       {}});
        std::set<std::string> distinct;
        for (const auto& id : chosen)
        {
            if (!id.is_string() || !distinct.insert(id.get<std::string>()).second)
                throw ErrorException(Error{"tool_dispatcher",
                                           "terminal_manager",
                                           "validation_error",
                                           "Invalid or duplicate terminal ID",
                                           {},
                                           {}});
            ids.push_back(id);
        }
    }
    else
        for (const auto& [id, owner] : terminals_)
            ids.push_back(id);
    // Fail the entire request if ANY ID is foreign, before reading any
    // command. Never leak the presence or contents of another owner.
    for (const auto& id : ids)
        if (!terminals_.contains(id.get<std::string>()))
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_manager",
                                       "validation_error",
                                       "Terminal is not owned by this conversation",
                                       {{{"terminalId", id}}},
                                       {}});

    auto groups = nlohmann::json::array();
    auto commands = nlohmann::json::array();
    std::ostringstream text;
    text << "terminals: " << ids.size() << '\n';
    for (const auto& id : ids)
    {
        auto entry = manager(id.get<std::string>());
        for (const auto& command : entry.at("commands"))
            commands.push_back(command);
        groups.push_back({{"terminalId", id},
                          {"commands", std::move(entry.at("commands"))},
                          {"status", entry.at("status")},
                          {"running", entry.at("running")},
                          {"exitCode", entry.at("exitCode")},
                          {"logPath", entry.at("logPath")}});
        text << '\n' << entry.at("output").get<std::string>();
    }
    const auto total = commands.size();
    return {{"terminalIds", std::move(ids)},
            {"terminals", std::move(groups)},
            {"commands", std::move(commands)},
            {"title", "TerminalManager"},
            {"metadata", {{"count", total}, {"scope", multiple ? "selected" : "all"}}},
            {"output", text.str()}};
}
nlohmann::json TerminalRegistry::execute(const nlohmann::json& plan, std::stop_token request_stop,
                                         account_sandbox::network_access network, bool host_loopback,
                                         const std::vector<std::filesystem::path>& write_grants,
                                         bool trusted_unsandboxed)
{
    if (request_stop.stop_requested() || owner_close_.stop_requested())
        throw ErrorException(Error{
            "tool_dispatcher", "terminal_control", "cancelled", "Session cancellation was requested", {}, {}});
    const auto operation = plan.at("operation").get<std::string>();
    if (plan.contains("commandId"))
        throw ErrorException(Error{"tool_dispatcher",
                                   operation,
                                   "validation_error",
                                   "Terminal operations accept terminalId only; commandId is retired",
                                   {},
                                   {}});
    if (operation == "terminal_command_status" || operation == "terminal_command_await")
    {
        const auto& id = plan.at("terminalId").get_ref<const std::string&>();
        const auto terminal = terminals_.find(id);
        if (terminal == terminals_.end() || !terminal->second.process)
            throw ErrorException(Error{"tool_dispatcher",
                                       operation,
                                       "state_error",
                                       "Command is no longer owned by this terminal",
                                       {{{"terminalId", id}}},
                                       {}});
        if (operation == "terminal_command_await")
            return terminal->second.process->await_result(plan.at("wait_ms").get<std::uint32_t>(),
                                                          request_stop);
        return terminal->second.process->status();
    }
    if (operation == "terminal_snapshot")
        return snapshot();
    if (operation == "terminal_list")
        return list();
    if (operation == "terminal_run")
        return run(plan, network, host_loopback, request_stop, write_grants, trusted_unsandboxed);
    if (operation == "terminal_manager")
        return manager(plan);
    if (operation != "terminal_command")
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_control",
                                   "protocol_error",
                                   "Unknown terminal plan operation",
                                   {{{"operation", operation}}},
                                   {}});
    const auto id = plan.at("terminalId").get<std::string>();
    const auto action = plan.at("action").get<std::string>();
    const auto found = terminals_.find(id);
    if (found == terminals_.end())
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_control",
                                   "validation_error",
                                   "Terminal is not owned by this conversation runtime",
                                   {{{"terminalId", id}}},
                                   {}});
    auto& owner = found->second;
    if (action == "finish_early")
    {
        if (!owner.process)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_finish_early",
                                       "state_error",
                                       "Terminal has no native process",
                                       {{{"terminalId", id}}},
                                       {}});
        if (plan.contains("message") && (!plan.at("message").is_string() ||
                                         plan.at("message").get_ref<const std::string&>().size() > 16384))
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_finish_early",
                                       "validation_error",
                                       "User message must be a string of at most 16384 bytes",
                                       {{{"terminalId", id}}},
                                       {}});
        const auto message = plan.contains("message")
                                 ? std::optional<std::string>(plan.at("message").get<std::string>())
                                 : std::nullopt;
        auto response = owner.process->finish_early(message, timeout_ms_);
        update_command_state(owner.command_state, response);
        response["action"] = action;
        return response;
    }
    if (action == "input")
    {
        if (owner.killed || owner.closed)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_input",
                                       "state_error",
                                       "Terminal has been closed",
                                       {{{"terminalId", id}}},
                                       {}});
        if (!owner.pty)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_input",
                                       "validation_error",
                                       "TerminalInput requires a PTY-backed terminal",
                                       {{{"terminalId", id}}},
                                       {}});
        if (!owner.process)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_input",
                                       "state_error",
                                       "Terminal has no native process accepting input",
                                       {{{"terminalId", id}}},
                                       {}});
        const auto& raw = plan.at("bytes");
        if (!raw.is_array() || raw.empty())
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_input",
                                       "validation_error",
                                       "Raw input must be a nonempty numeric byte array",
                                       {{{"terminalId", id}}},
                                       {}});
        for (const auto& value : raw)
            if (!value.is_number_integer() || value.get<std::int64_t>() < 0 ||
                value.get<std::int64_t>() > 255)
                throw ErrorException(Error{"tool_dispatcher",
                                           "terminal_input",
                                           "validation_error",
                                           "Raw input contains a non-byte value",
                                           {{{"terminalId", id}}},
                                           {}});
        const auto binary = raw.get<std::vector<std::uint8_t>>();
        // Input is routed to this terminal's one native process only.
        owner.process->write_raw(std::string(binary.begin(), binary.end()));
        return {
            {"terminalId", id}, {"action", "input"}, {"status", "queued"}, {"queuedBytes", binary.size()}};
    }
    else if (action == "resize")
    {
        if (!owner.pty)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_resize",
                                       "validation_error",
                                       "Cannot resize a terminal started with pty=false",
                                       {{{"terminalId", id}}},
                                       {}});
        owner.size = {plan.at("columns").get<std::uint16_t>(), plan.at("rows").get<std::uint16_t>()};
        if (owner.process && owner.process->status().at("running").get<bool>())
            owner.process->resize(owner.size, timeout_ms_);
    }
    else if (action == "kill")
    {
        if (owner.process)
        {
            if (owner.process->status().at("running").get<bool>())
                owner.process->kill(timeout_ms_);
            owner.process->cleanup_logs();
        }
        owner.killed = true;
    }
    else if (action == "close")
    {
        owner.closed = true;
        if (owner.process && owner.process->status().at("running").get<bool>())
            owner.process->close_input();
    }
    else if (action != "status")
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_control",
                                   "protocol_error",
                                   "Unknown terminal action",
                                   {{{"action", action}}},
                                   {}});
    auto value = terminal_status(id, owner);
    value["action"] = action;
    if (action == "kill")
    {
        value["killed"] = true;
        value["running"] = false;
        value["status"] = "killed";
    }
    return value;
}
void TerminalRegistry::finish(nlohmann::json& packet, std::stop_token request_stop,
                              account_sandbox::network_access network)
{
    const auto name = packet.at("tool_call").at("function").at("name").get<std::string>();
    if (name != "TerminalRun" && name != "TerminalInput" && name != "TerminalManager" &&
        name != "TerminalList" && name != "TerminalStatus" && name != "TerminalKill" &&
        name != "TerminalClose")
        return;
    auto& message = packet.at("result");
    auto body = nlohmann::json::parse(message.at("content").get<std::string>());
    auto& item = body.at("results").at(0);
    if (item.at("ok").get<bool>())
    {
        try
        {
            auto response = execute(item.at("value"), request_stop, network);
            format_terminal_result_for_model(name, response);
            item = {{"ok", true}, {"value", std::move(response)}, {"error", nullptr}};
        }
        catch (...)
        {
            item = {{"ok", false},
                    {"value", nullptr},
                    {"error", exception_error("terminal_control", std::current_exception())}};
        }
    }
    message["content"] = body.dump();
}
} // namespace tool_dispatcher::native
