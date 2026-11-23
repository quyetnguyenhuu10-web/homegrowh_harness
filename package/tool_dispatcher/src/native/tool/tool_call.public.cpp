#include "tool_call.h"
#include "tool_worker.h"
#include "computer_resident.h"
#include "process_request.h"
#include "terminal/broker.h"
#include "tool_call.publish.support_public.h"
#include <message_hub/message_hub.h>
#include "terminal/result_text.h"
#include "terminal/reply_frames.h"
#include "terminal/registry.h"
#include <native/error.shared_leaf.h>
#include <limits>
#include <Windows.h>
namespace tool_dispatcher::native
{
namespace
{
// Hardcoded, exact tool IDs. Neither tool descriptions nor model
// arguments can opt arbitrary tools out of filesystem PSEC.
bool computer_use_tool(const nlohmann::json& call)
{
    if (!call.is_object() || !call.contains("function") || !call.at("function").is_object() ||
        !call.at("function").contains("name") || !call.at("function").at("name").is_string())
        return false;
    const auto& name = call.at("function").at("name").get_ref<const std::string&>();
    static constexpr std::string_view allowed[] = {
        "ComputerMovePoint",        "ComputerLeftClickPoint",    "ComputerRightClickPoint",
        "ComputerDoubleClickPoint", "ComputerScrollPoint",       "ComputerTypeTextPoint",
        "ComputerPressKeyPoint",    "ComputerDragPoint",         "ComputerMoveElement",
        "ComputerLeftClickElement", "ComputerRightClickElement", "ComputerDoubleClickElement",
        "ComputerScrollElement",    "ComputerTypeTextElement",   "ComputerPressKeyElement",
        "ComputerDragElement",      "ComputerListElements",      "ComputerScreenshotWindow",
        "ComputerGetWindow",        "ComputerScanWindows",       "ComputerRegisterSession",
        "ComputerCancelSession",
    };
    for (const auto allowed_name : allowed)
        if (name == allowed_name)
            return true;
    return false;
}
} // namespace
ToolCallHandler::ToolCallHandler(EventPortCapabilities port, const std::filesystem::path& workspace_path,
                                 const RuntimeRequirements& runtime, const nlohmann::json& tool_definitions,
                                 std::uint32_t tool_result_timeout_ms, std::stop_token close_token,
                                 const std::string& terminal_owner_id,
                                 const std::string& conversation_id,
                                 const std::string& terminal_delta_endpoint,
                                 const std::string& terminal_delta_address, bool publish_results)
    : port_(port), workspace_path_(workspace_path), runtime_(runtime), tool_definitions_(tool_definitions),
      tool_result_timeout_ms_(tool_result_timeout_ms), close_token_(close_token),
      publish_results_(publish_results),
      terminals_(std::make_unique<TerminalBroker>(port_, workspace_path, runtime, tool_result_timeout_ms,
                                                  terminal_owner_id, conversation_id,
                                                  terminal_delta_endpoint, terminal_delta_address,
                                                  &message_hub::Client::connect,
                                                  &format_terminal_result_for_model,
                                                  [](std::string id) -> TerminalReplyDecoder {
                                                      auto decoder = std::make_shared<TerminalReplyAssembler>(std::move(id));
                                                      return [decoder](std::span<const std::uint8_t> payload) {
                                                          return decoder->accept(payload);
                                                      };
                                                  },
                                                  [registry = std::shared_ptr<TerminalRegistry>{}, port = port_,
                                                   workspace = workspace_path, &runtime,
                                                   timeout = tool_result_timeout_ms,
                                                   owner_id = terminal_owner_id](
                                                      const nlohmann::json& plan, std::stop_token stopped,
                                                      account_sandbox::network_access network, bool loopback,
                                                      const std::vector<std::filesystem::path>& grants,
                                                      bool unsandboxed) mutable -> nlohmann::json {
                                                      if (!registry)
                                                      {
                                                          if (owner_id.empty())
                                                              throw ErrorException(Error{
                                                                  "tool_dispatcher", "terminal_owner",
                                                                  "permission_denied",
                                                                  "A trusted conversation owner is required for TerminalRun",
                                                                  {}, {}});
                                                          registry = std::make_shared<TerminalRegistry>(
                                                              port, workspace, runtime, timeout,
                                                              std::function<void(const std::string&, std::string_view, bool)>{},
                                                              resolve_terminal_owner_log_directory(
                                                                  runtime.runtime_path, owner_id));
                                                      }
                                                      return registry->execute(plan, stopped, network, loopback,
                                                                               grants, unsandboxed);
                                                  }))
{
}
ToolCallHandler::~ToolCallHandler() = default;
HandledToolCall ToolCallHandler::finish(HandledToolCall&& handled, const nlohmann::json& origin)
{
    if (!publish_results_)
        return std::move(handled);
    const auto id = handled.tool_call.value("id", std::string());
    publish_tool_events(port_, handled, origin, id);
    emitted_results_.insert(id);
    return std::move(handled);
}
HandledToolCall ToolCallHandler::publish(HandledToolCall&& handled) { return finish(std::move(handled)); }
bool ToolCallHandler::has_result(const std::string& call_id) const
{
    return emitted_results_.contains(call_id);
}
HandledToolCall ToolCallHandler::group_result(const nlohmann::json& call, const nlohmann::json& status,
                                              const std::optional<Error>& error, const nlohmann::json& origin)
{
    const auto& id = call.at("id").get_ref<const std::string&>();
    nlohmann::json content = error ? nlohmann::json{{"status", "error"}, {"error", *error}} : status;
    return finish(
        {nlohmann::json(call), {{"role", "tool"}, {"tool_call_id", id}, {"content", content.dump()}}},
        origin);
}
HandledToolCall ToolCallHandler::unfinished(const nlohmann::json& call, const nlohmann::json& origin)
{
    if (!call.is_object() || !call.contains("id") || !call.at("id").is_string() ||
        call.at("id").get_ref<const std::string&>().empty())
        throw ErrorException(Error{"tool_dispatcher",
                                   "unfinished_tool_result",
                                   "validation_error",
                                   "A real tool call ID is required for a missing result",
                                   {},
                                   {}});
    const auto& id = call.at("id").get_ref<const std::string&>();
    if (has_result(id))
        throw ErrorException(Error{"tool_dispatcher",
                                   "unfinished_tool_result",
                                   "state_error",
                                   "Tool call already has a result",
                                   {{{"call_id", id}}},
                                   {}});
    Error cancellation{"tool_runtime",    "unfinished_tool_result", "cancelled",
                       "Chưa có kết quả", {{{"call_id", id}}},      {}};
    return finish(timeout_tool_result(call, cancellation), origin);
}
account_sandbox::native_request ToolCallHandler::worker_request()
{
    const auto path = runtime_.runtime_path.u8string();
    auto input = nlohmann::json{{"mode", "stream"},
                                {"version", 1},
                                {"settings_path", std::string(path.begin(), path.end())},
                                {"tool_definitions", tool_definitions_}}
                     .dump() +
                 "\n";
    return process_request(workspace_path_, runtime_, runtime_.tool_runtime_executable, workspace_path_,
                           runtime_.tool_runtime_arguments, std::move(input),
                           &account_sandbox::configure_filesystem_permissions);
}
HandledToolCall ToolCallHandler::execute(const nlohmann::json& call, bool trusted_unsandboxed)
{
    const bool computer = computer_use_tool(call);
    const auto& name = call.at("function").at("name").get_ref<const std::string&>();
    // The resident terminal and ComputerUse processes have independent
    // lifetimes/policies. Until they support trusted per-Send read-only
    // policy transitions, do not allow them to bypass workspace RO by
    // launching or controlling a writable resident process.
    if (runtime_.workspace_read_only &&
        (computer || name == "TerminalRun" || name == "TerminalInput" || name == "TerminalManager"))
        return finish(timeout_tool_result(
            call, Error{"tool_dispatcher",
                        "workspace_read_only",
                        "permission_denied",
                        "This tool cannot run under workspace read-only mode; use a sandboxed ordinary tool",
                        {{{"tool", name}}},
                        {}}));
    const bool registration = name == "ComputerRegisterSession";
    const bool cancellation = name == "ComputerCancelSession";
    if (computer)
    {
        // The user may have pressed ESC on the visual session pill.
        // A subsequent explicit Register may start a new process; an
        // explicit Cancel must be idempotent even after that process exited.
        if (computer_process_ && !computer_process_->running() && (registration || cancellation))
            computer_process_.reset();
        if (!computer_process_ && !registration && !cancellation)
            return finish(timeout_tool_result(call, Error{"computer_use_v2",
                                                          "require_active_session",
                                                          "session_inactive",
                                                          "Computer Use session is inactive; register first",
                                                          {},
                                                          {}}));
        if (cancellation && !computer_process_)
        {
            const auto id = call.at("id").get<std::string>();
            const nlohmann::json response{
                {"version", 1},
                {"tool", name},
                {"call_id", id},
                {"results", nlohmann::json::array(
                                {{{"ok", true}, {"value", {{"active", false}}}, {"error", nullptr}}})}};
            return finish({nlohmann::json(call),
                           {{"role", "tool"}, {"tool_call_id", id}, {"content", response.dump()}}});
        }
        try
        {
            if (!computer_process_)
            {
                auto executable = runtime_.tool_runtime_executable;
                if (_wcsicmp(executable.filename().c_str(), L"homegrowth_harness.exe") != 0)
                    executable = executable.parent_path() / L"homegrowth_harness.exe";
                if (!std::filesystem::is_regular_file(executable))
                    throw ErrorException(Error{"tool_dispatcher",
                                               "computer_resident",
                                               "dependency_error",
                                               "Computer Use executable does not exist",
                                               {{{"path", executable.string()}}},
                                               {}});
                computer_process_ = std::make_unique<ComputerResident>(
                    executable, workspace_path_, &message_hub::Client::connect);
            }
            // A new per-call IPC client talks directly to the same
            // Session-owned PID. A failed client/worker cannot poison
            // subsequent calls with an enduring worker_unavailable flag.
            auto packet = computer_process_->execute(call, tool_result_timeout_ms_, close_token_);
            if (registration)
            {
                bool succeeded = false;
                const auto& body = packet.at("result").at("content");
                if (body.is_string())
                {
                    const auto native = nlohmann::json::parse(body.get<std::string>());
                    succeeded = native.at("results").at(0).value("ok", false);
                }
                // Failed overlay startup must not leave a dormant resident
                // process alive merely because registration was attempted.
                if (!succeeded)
                    computer_process_.reset();
            }
            if (cancellation)
                computer_process_.reset();
            return finish({std::move(packet.at("tool_call")), std::move(packet.at("result"))});
        }
        catch (...)
        {
            // Registration failure must not leave a started process
            // accidentally enabled. Cancellation always kills it.
            if (registration || cancellation)
                computer_process_.reset();
            return finish(
                timeout_tool_result(call, exception_error("computer_resident", std::current_exception())));
        }
    }
    auto& worker = worker_;
    auto& failure = worker_failure_;
    if (failure)
        return finish(
            timeout_tool_result(call, Error{"tool_dispatcher",
                                            "approve_tool",
                                            "worker_unavailable",
                                            "Tool runtime cannot accept another command after its failure",
                                            {},
                                            {Error(*failure)}}));
    nlohmann::json packet;
    try
    {
        if (!worker)
            worker = std::make_unique<ToolWorker>(worker_request(), close_token_);
        packet = worker->execute(call, tool_result_timeout_ms_);
    }
    catch (...)
    {
        if (close_token_.stop_requested())
            throw;
        // A native launch failure, a broken worker pipe and a timeout are
        // all failures of this tool call. Preserve the original six-field
        // error in a correlated result so the provider can continue.
        // The worker's state is no longer trustworthy for later calls.
        failure = exception_error("tool_worker", std::current_exception());
        return finish(timeout_tool_result(call, *failure));
    }
    HandledToolCall handled;
    try
    {
        // SESSION_V2_TERMINAL_NOTE(2026-10-12):
        // tool_runtime's native Terminal interception returns a validated
        // terminal_run/terminal_command PLAN as an ok result. The public
        // TypeScript @hh/tools Terminal executor intentionally returns
        // missing_session when called standalone; Session must finalize
        // the native plan here so Terminal never escapes its sandbox owner.
        terminals_->finish(packet, close_token_, runtime_.network, trusted_unsandboxed);
        handled = {std::move(packet.at("tool_call")), std::move(packet.at("result"))};
    }
    catch (...)
    {
        if (close_token_.stop_requested())
            throw;
        // A rejected terminal plan is reported to its invoking model tool;
        // a healthy resident ToolWorker remains available for other calls.
        handled = timeout_tool_result(call, exception_error("terminal_result", std::current_exception()));
    }
    // Only emit after the tool operation has been converted to a result.
    // Event transport failures still propagate as Session failures.
    return finish(std::move(handled));
}
void ToolCallHandler::finish_worker()
{
    if (worker_ && !worker_failure_)
        worker_->finish();
    worker_.reset();
    worker_failure_.reset();
    // ComputerResident remains alive across provider Requests and is not
    // coupled to any ordinary ToolWorker transport.
}
void ToolCallHandler::cancel_worker() noexcept
{
    worker_.reset();
    computer_process_.reset();
}
} // namespace tool_dispatcher::native
