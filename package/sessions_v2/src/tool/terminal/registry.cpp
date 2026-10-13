#include "registry.h"
#include <error/error.h>
#include <Windows.h>
#include <bcrypt.h>
#include <mutex>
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
        std::function<void(const std::string&, std::string_view)> live_output)
        : workspace_(workspace), runtime_(runtime), timeout_ms_(timeout_ms),
          live_output_(std::move(live_output)) {}
    TerminalRegistry::~TerminalRegistry()
    {
        owner_close_.request_stop();
        // TerminalProcess joins its sandbox worker thread on destruction.
        // This is shutdown of the owning runtime, NOT the end of a Send.
        terminals_.clear();
    }
    bool TerminalRegistry::matches(const std::filesystem::path& workspace,
        const RuntimeRequirements& runtime, std::uint32_t timeout) const
    {
        return workspace_ == workspace && timeout_ms_ == timeout
            && runtime_.runtime_path == runtime.runtime_path
            && runtime_.tool_runtime_executable == runtime.tool_runtime_executable
            // Network may change between Sends: only newly launched terminals
            // receive the current Session policy, not existing terminals.
            && runtime_.read_execute_roots == runtime.read_execute_roots;
    }
    std::shared_ptr<TerminalRegistry> acquire_terminal_registry(
        const std::string& owner_id, const std::filesystem::path& workspace,
        const RuntimeRequirements& runtime, std::uint32_t timeout)
    {
        // SESSION_V2_TERMINAL_NOTE(2026-10-12): Native owner store spans
        // sessions only within THIS live session_runtime_v2.exe. The plugin
        // must reuse that executable across Sends; restarting it loses the
        // registry and its terminalId lookup. Never key by workspace alone:
        // separate conversations using the same repo must not share terminals.
        if (owner_id.empty())
            return std::make_shared<TerminalRegistry>(workspace, runtime, timeout);
        static std::mutex mutex;
        static std::map<std::string, std::shared_ptr<TerminalRegistry>> owners;
        std::lock_guard lock(mutex);
        if (const auto found = owners.find(owner_id); found != owners.end()) {
            if (!found->second->matches(workspace, runtime, timeout))
                throw ErrorException(Error{"sessions_v2", "terminal_owner", "permission_denied",
                    "A conversation terminal owner cannot change workspace or native filesystem policy",
                    {{{"terminal_owner_id", owner_id}}}, {}});
            return found->second;
        }
        auto created = std::make_shared<TerminalRegistry>(workspace, runtime, timeout);
        owners.emplace(owner_id, created);
        return created;
    }
    nlohmann::json TerminalRegistry::run(const nlohmann::json& plan,
        account_sandbox::network_access network)
    {
        const auto command = plan.at("command").get<std::string>();
        auto request = process_request(workspace_, runtime_,
            std::filesystem::u8path(plan.at("executable").get<std::string>()),
            std::filesystem::u8path(plan.at("working_directory").get<std::string>()),
            plan.at("arguments").get<std::vector<std::string>>());
        // PSEC is immutable for the life of this terminal. The runtime
        // stored by the registry belongs to its initial Session; do not use
        // its network field for terminals created by later Sessions.
        request.network = network;
        request.terminal.emplace();
        request.terminal->size = {plan.at("columns").get<std::uint16_t>(), plan.at("rows").get<std::uint16_t>()};
        auto id = create_id();
        auto process = std::make_unique<TerminalProcess>(std::string(id), std::move(request),
            owner_close_.get_token(), live_output_);
        process->await_start(timeout_ms_);
        process->write(std::string(command), false);
        auto result = process->status();
        result["action"] = "run";
        terminals_.emplace(std::move(id), std::move(process));
        return result;
    }
    nlohmann::json TerminalRegistry::list() const
    {
        nlohmann::json entries = nlohmann::json::array();
        // Scoped by trusted conversation owner; include exited terminals
        // whose retained output/status may still be accessed.
        for (const auto& [id, terminal] : terminals_)
        {
            const auto status = terminal->status();
            entries.push_back({
                {"terminalId", id},
                {"pid", status.at("pid")},
                {"running", status.at("running")},
                {"status", status.at("status")}
            });
        }
        return {{"terminals", std::move(entries)}};
    }
    nlohmann::json TerminalRegistry::execute(const nlohmann::json& plan,
        std::stop_token request_stop, account_sandbox::network_access network)
    {
        if (request_stop.stop_requested() || owner_close_.stop_requested()) throw ErrorException(Error{"sessions_v2", "terminal_control", "cancelled",
            "Session cancellation was requested", {}, {}});
        const auto operation = plan.at("operation").get<std::string>();
        if (operation == "terminal_list") return list();
        if (operation == "terminal_run") return run(plan, network);
        if (operation != "terminal_command") throw ErrorException(Error{"sessions_v2", "terminal_control", "protocol_error",
            "Unknown terminal plan operation", {{{"operation", operation}}}, {}});
        const auto id = plan.at("terminalId").get<std::string>();
        const auto action = plan.at("action").get<std::string>();
        const auto found = terminals_.find(id);
        if (found == terminals_.end()) throw ErrorException(Error{"sessions_v2", "terminal_control", "validation_error",
            "Terminal is not owned by this conversation runtime", {{{"terminalId", id}}}, {}});
        auto& process = *found->second;
        if (action == "read") {
            auto value = process.read(plan.at("cursor").get<std::uint64_t>(), plan.at("limit").get<std::size_t>());
            value["action"] = action; return value;
        }
        if (action == "write") process.write(plan.at("command").get<std::string>(), plan.value("stopBefore", true));
        else if (action == "input") {
            const auto& raw = plan.at("bytes");
            if (!raw.is_array() || raw.empty() || raw.size() > 65536)
                throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
                    "Raw input must be a numeric byte array of 1..65536 items",
                    {{{"terminalId", id}}}, {}});
            for (const auto& value : raw)
                if (!value.is_number_integer() || value.get<std::int64_t>() < 0
                    || value.get<std::int64_t>() > 255)
                    throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
                        "Raw input contains a non-byte value", {{{"terminalId", id}}}, {}});
            const auto binary = raw.get<std::vector<std::uint8_t>>();
            process.write_raw(std::string(binary.begin(), binary.end()));
        }
        else if (action == "resize") process.resize(
            {plan.at("columns").get<std::uint16_t>(), plan.at("rows").get<std::uint16_t>()}, timeout_ms_);
        else if (action == "kill") process.kill(timeout_ms_);
        else if (action == "close") process.close_input();
        else if (action != "status") throw ErrorException(Error{"sessions_v2", "terminal_control", "protocol_error",
            "Unknown terminal action", {{{"action", action}}}, {}});
        auto value = process.status(); value["action"] = action; return value;
    }
    void TerminalRegistry::finish(nlohmann::json& packet, std::stop_token request_stop,
        account_sandbox::network_access network)
    {
        const auto name = packet.at("tool_call").at("function").at("name").get<std::string>();
        if (name != "TerminalRun" && name != "TerminalWrite" && name != "TerminalRead" && name != "TerminalList"
            && name != "TerminalStatus" && name != "TerminalResize" && name != "TerminalKill" && name != "TerminalClose") return;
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
