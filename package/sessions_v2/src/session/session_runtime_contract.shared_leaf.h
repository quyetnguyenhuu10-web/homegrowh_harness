#pragma once

// @shared-leaf-reason: SessionData contains ToolCallHandler by value and owns
// StreamingTurn by unique_ptr, while independent ToolWorker/StreamingTurn owners
// require their exact original layouts and signatures. These are canonical
// native class declarations only; execution, shutdown and permission enforcement
// remain in the original .cpp owners.
// @shared-leaf-alternatives: Forward declarations cannot complete the by-value
// Session members. Copying class bodies changes ABI/ODR risk; transitive imports
// of either independent policy leaf would reintroduce the source boundary.
#include <account_sandbox>
#include <session_v2>
#include <turn_result.contract.h>
#include <event_port_capabilities.contract.h>

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <stop_token>
#include <string>
#include <thread>
#include <unordered_set>
#include <utility>
#include <vector>

namespace sessions_v2::detail
{
struct RuntimeRequirements;
struct HandledToolCall;
class ToolWorker;
class ComputerResident;
class TerminalBroker;
HandledToolCall timeout_tool_result(const nlohmann::json& call, const Error& error);
class ToolCallHandler final
{
  public:
    ToolCallHandler(EventPortCapabilities port, const std::filesystem::path& workspace_path, const RuntimeRequirements& runtime,
                    const nlohmann::json& tool_definitions, std::uint32_t tool_result_timeout_ms,
                    std::stop_token close_token = {}, const std::string& terminal_owner_id = {},
                    const std::filesystem::path& conversation_db_path = {},
                    const std::string& conversation_id = {}, const std::string& terminal_delta_endpoint = {},
                    const std::string& terminal_delta_address = {}, bool publish_results = true);
    ~ToolCallHandler();
    HandledToolCall execute(const nlohmann::json& raw_tool_call, bool trusted_unsandboxed = false);
    // Publish a completed isolated batch worker's result through the
    // Session's single event ledger and cancellation reconciliation.
    HandledToolCall publish(HandledToolCall&& handled);
    HandledToolCall group_result(const nlohmann::json& call, const nlohmann::json& status,
                                 const std::optional<Error>& error, const nlohmann::json& origin = nullptr);
    // Produce a correlated ordinary tool_result without invoking a worker.
    // Used only by the Session's explicit cancellation reconciliation.
    HandledToolCall unfinished(const nlohmann::json& tool_call, const nlohmann::json& origin = nullptr);
    bool has_result(const std::string& call_id) const;
    void finish_worker();
    void cancel_worker() noexcept;

  private:
    const EventPortCapabilities port_;
    HandledToolCall finish(HandledToolCall&& handled, const nlohmann::json& origin = nullptr);
    account_sandbox::native_request worker_request();
    const std::filesystem::path& workspace_path_;
    const RuntimeRequirements& runtime_;
    const nlohmann::json& tool_definitions_;
    std::uint32_t tool_result_timeout_ms_;
    std::stop_token close_token_;
    std::unique_ptr<ToolWorker> worker_;
    std::optional<Error> worker_failure_;
    std::unique_ptr<ComputerResident> computer_process_;
    std::unordered_set<std::string> emitted_results_;
    bool publish_results_ = true;
    std::unique_ptr<TerminalBroker> terminals_;
};
} // namespace sessions_v2::detail

namespace sessions_v2::detail
{
class RequestDispatch;
// Snapshot projection is owned by the same streaming-turn implementation;
// it never executes provider-supplied tool arguments.
std::optional<nlohmann::json> parse_tool_snapshot(
    const nlohmann::json& streamed_call,
    const nlohmann::json& tool_definitions,
    std::uint64_t tool_index);

struct TurnInput final
{
    std::string credential_signature;
    std::string endpoint;
    std::string model_id;
    nlohmann::json request_options = nlohmann::json::object();
    nlohmann::json request_protocol = nlohmann::json::object();
    sessions_v2::TransportProvider selected_provider;
    std::string compaction_prompt;
    std::string context_prompt;
    nlohmann::json session_current;
    nlohmann::json tool_definitions;
    nlohmann::json history;
    bool compact;
    std::filesystem::path workspace_path;
    bool image_enabled = false;
    nlohmann::json tool_origins = nlohmann::json::object();
    nlohmann::json enabled_extensions = nlohmann::json::array();
    // Native Session-owned inputs correlated to this exact provider
    // Request. The Request body must include them in original FIFO order.
    std::vector<std::pair<std::string, std::string>> intervention_messages;
    std::string loop_id;
    bool transcript = true;
    RequestDispatch* dispatch = nullptr;
    std::uint64_t retry_origin_turn_id = 0;
    std::uint32_t retry_attempt = 0;
    std::uint32_t retry_maximum = 0;
    EventPortCapabilities event_port;
    // Session Public composes the Request executor. Streaming state owns
    // the callbacks and tool queue without importing Request's implementation.
    TurnResult (*execute_turn)(const TurnInput&,
                              const std::function<void(const nlohmann::json&)>&,
                              const std::function<void(const nlohmann::json&)>&,
                              std::stop_token, const std::function<void()>&);
    RequestRunner request_runner = nullptr;
};

class StreamingTurn final
{
  public:
    StreamingTurn(EventPortCapabilities port, TurnInput&& input, std::uint64_t id, std::uint64_t baseline, std::uint64_t limit,
                  std::stop_token close_token,
                  std::uint64_t (*checked_add)(std::uint64_t, std::uint64_t),
                  std::uint64_t (*exact_context_usage)(const sessions_v2::RequestUsage&),
                  std::uint64_t (*estimate_context)(const nlohmann::json&));
    ~StreamingTurn();
    StreamingTurn(const StreamingTurn&) = delete;
    StreamingTurn& operator=(const StreamingTurn&) = delete;
    StreamingRequestStatus status();
    [[nodiscard]] std::uint64_t id() const noexcept { return id_; }
    [[nodiscard]] bool retryable_failure();
    StreamingRequestStatus wait();
    void stage_external_result(std::uint64_t id, std::uint64_t index, const std::string& call_id,
                               const std::string& tool_name, nlohmann::json result);
    nlohmann::json reserve(std::uint64_t id, std::uint64_t index);
    // Observe the exact next ready, unreserved provider call without
    // claiming execution. Used by the trusted terminal grant command.
    nlohmann::json ready_for_terminal_grant(std::uint64_t id, std::uint64_t index);
    std::vector<std::pair<std::uint64_t, nlohmann::json>>
    batch_calls(std::uint64_t id, const std::vector<std::uint64_t>& indices);
    void reserve_batch(std::uint64_t id, const std::vector<std::uint64_t>& indices);
    nlohmann::json consume_external_result(std::uint64_t index, const nlohmann::json& call);
    void accept(std::uint64_t index, HandledToolCall&& handled);
    void require_complete(std::uint64_t id);
    nlohmann::json request_messages();
    TurnResult take_result();
    nlohmann::json results();
    nlohmann::json canonical_calls();
    // Snapshot provider-confirmed IDs that have no accepted tool result.
    // Safe after stopping the model thread; excludes synthetic snapshot IDs.
    nlohmann::json unresolved_calls();
    void cancel() noexcept;

  private:
    const EventPortCapabilities port_;
    struct Entry final
    {
        nlohmann::json call;
        nlohmann::json snapshot_call;
        nlohmann::json canonical;
        nlohmann::json result;
        std::optional<nlohmann::json> external_result;
        std::string external_call_id;
        std::string external_tool_name;
        bool external_result_staged = false;
        bool snapshot_ready = false;
        bool ready = false;
        bool running = false;
        bool completed = false;
    };
    using Queue = std::map<std::uint64_t, Entry>;
    Queue::iterator next();
    StreamingRequestStatus locked_status();
    void observe(const nlohmann::json& snapshot, const nlohmann::json& tool_definitions,
                 const nlohmann::json& tool_origins, const nlohmann::json& enabled_extensions);
    void run(TurnInput&& input, std::stop_token stop) noexcept;
    void check_error();
    void require_id(std::uint64_t id);
    std::uint64_t usage();
    void emit_usage();

    std::mutex mutex_;
    std::condition_variable changed_;
    Queue queue_;
    const std::uint64_t id_;
    std::uint64_t baseline_;
    const std::uint64_t limit_;
    // Session Public composition supplies the validated context arithmetic.
    // StreamingTurn neither imports nor owns those independent context leaves.
    std::uint64_t (*const checked_add_)(std::uint64_t, std::uint64_t);
    std::uint64_t (*const exact_context_usage_)(const sessions_v2::RequestUsage&);
    std::uint64_t (*const estimate_context_)(const nlohmann::json&);
    std::uint64_t completed_ = 0;
    bool done_ = false;
    bool exact_ = false;
    nlohmann::json request_messages_ = nlohmann::json::array();
    nlohmann::json results_ = nlohmann::json::array();
    std::optional<TurnResult> result_;
    std::exception_ptr error_;
    std::atomic_bool response_started_{false};
    std::jthread model_;
    std::optional<std::stop_callback<std::function<void()>>> close_callback_;
};
} // namespace sessions_v2::detail
