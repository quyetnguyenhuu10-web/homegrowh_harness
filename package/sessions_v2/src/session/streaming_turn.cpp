#include "streaming_turn.h"
#include <tool/execute_extensions.shared_leaf.h>
#include <error/error.shared_leaf.h>
#include <event_port>

#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <string_view>
#include <unordered_set>

namespace sessions_v2::detail
{
namespace
{
[[noreturn]] void reject(const char* message, nlohmann::json&& data)
{
    throw ErrorException(
        Error{"sessions_v2", "tool_control", "validation_error", message, {std::move(data)}, {}});
}

} // namespace

StreamingTurn::StreamingTurn(EventPortCapabilities port, TurnInput&& input, std::uint64_t id, std::uint64_t baseline, std::uint64_t limit,
                             std::stop_token close_token,
                             std::uint64_t (*checked_add)(std::uint64_t, std::uint64_t),
                             std::uint64_t (*exact_context_usage)(const sessions_v2::RequestUsage&),
                             std::uint64_t (*estimate_context)(const nlohmann::json&))
    : port_(port), id_(id), baseline_(baseline), limit_(limit),
      checked_add_(checked_add), exact_context_usage_(exact_context_usage),
      estimate_context_(estimate_context),
      model_([this, input = std::move(input)](std::stop_token stop) mutable { run(std::move(input), stop); })
{
    close_callback_.emplace(close_token, std::function<void()>([this] { model_.request_stop(); }));
}

StreamingTurn::~StreamingTurn() { cancel(); }
void StreamingTurn::cancel() noexcept
{
    model_.request_stop();
    if (model_.joinable())
        model_.join();
}
void StreamingTurn::check_error()
{
    if (error_)
        std::rethrow_exception(error_);
}
void StreamingTurn::require_id(std::uint64_t id)
{
    if (id != id_)
        reject("Turn id is stale", {{"turn_id", id}, {"active_turn_id", id_}});
}
StreamingTurn::Queue::iterator StreamingTurn::next()
{
    auto head = queue_.begin();
    while (head != queue_.end() && head->second.completed)
        ++head;
    // A later index can arrive first. Wait for the missing head while streaming.
    if (!done_ && head != queue_.end() && head->first != completed_)
        return queue_.end();
    return head;
}
std::uint64_t StreamingTurn::usage()
{
    const auto estimate =
        results_.empty() ? 0
                         : estimate_context_(nlohmann::json{{"messages", results_}});
    return checked_add_(baseline_, estimate);
}
void StreamingTurn::emit_usage()
{
    checked_port(port_, event_port::Emit{"sessions_v2",
                                  event_port::Level::info,
                                  "context_usage",
                                  {},
                                  {{"turn_id", id_},
                                   {"used", usage()},
                                   {"limit", limit_},
                                   {"checkpoint", baseline_},
                                   {"checkpoint_exact", exact_},
                                   {"tools_completed", completed_}}});
}
void StreamingTurn::observe(const nlohmann::json& snapshot, const nlohmann::json& tool_definitions,
                            const nlohmann::json& tool_origins, const nlohmann::json& enabled_extensions)
{
    std::lock_guard lock(mutex_);
    for (const auto& item : snapshot)
    {
        const auto index = item.at("tool_index").get<std::uint64_t>();
        auto& entry = queue_[index];
        const auto& next_call = item.at("tool_call");
        const bool next_ready = item.at("ready").get<bool>();
        // An extension operation can mutate the Host catalog or open a
        // privileged panel. A provider must not invoke it merely by
        // guessing its name before LoadTool(extension) advertises it.
        if (next_ready && next_call.is_object() && next_call.contains("function") &&
            next_call.at("function").is_object() && next_call.at("function").contains("name") &&
            next_call.at("function").at("name").is_string())
        {
            const auto& name = next_call.at("function").at("name").get_ref<const std::string&>();
            const auto& target = name;
            auto extensions = execute_extension_names(next_call);
            if (trusted_external_tool(target))
                extensions.push_back(target);
            for (const auto& extension : extensions)
            {
                const auto& catalogue = name == "Execute" ? enabled_extensions : tool_definitions;
                const bool advertised =
                    catalogue.is_array() &&
                    std::any_of(catalogue.begin(), catalogue.end(),
                                [&](const nlohmann::json& definition)
                                {
                                    return definition.is_object() && definition.contains("function") &&
                                           definition.at("function").is_object() &&
                                           definition.at("function").value("name", std::string{}) ==
                                               extension;
                                });
                if (!advertised)
                    reject("Extension tool called before loading extension group", {{"tool", name}});
            }
        }
        const bool call_changed = entry.call != next_call;
        if (call_changed)
        {
            entry.call = next_call;
        }

        const auto projected = parse_tool_snapshot(entry.call, tool_definitions, index);
        const auto event_origin = [&](const nlohmann::json& tool_call) -> nlohmann::json
        {
            if (!tool_call.is_object() || !tool_call.contains("function") ||
                !tool_call.at("function").is_object())
                return nullptr;
            const auto& function = tool_call.at("function");
            if (!function.contains("name") || !function.at("name").is_string())
                return nullptr;
            const auto& name = function.at("name").get_ref<const std::string&>();
            const auto it = tool_origins.find(name);
            return it == tool_origins.end() ? nlohmann::json(nullptr) : *it;
        };
        if (projected && (entry.snapshot_call != *projected || entry.snapshot_ready != next_ready))
        {
            entry.snapshot_call = *projected;
            entry.snapshot_ready = next_ready;
            nlohmann::json data{{"turn_id", id_},
                                {"tool_index", index},
                                {"tool_call", entry.snapshot_call},
                                {"ready", next_ready}};
            const auto origin = event_origin(entry.snapshot_call);
            if (!origin.is_null())
                data["origin"] = origin;
            checked_port(port_, event_port::Emit{
                "sessions_v2", event_port::Level::info, "tool_snapshot", {}, std::move(data)});
        }
        if (!entry.ready && next_ready)
        {
            entry.ready = true;
            nlohmann::json data{{"turn_id", id_}, {"tool_index", index}, {"tool_call", entry.call}};
            const auto origin = event_origin(entry.call);
            if (!origin.is_null())
                data["origin"] = origin;
            checked_port(port_,
                event_port::Emit{"sessions_v2", event_port::Level::info, "tool_ready", {}, std::move(data)});
        }
    }
    changed_.notify_all();
}
void StreamingTurn::run(TurnInput&& input, std::stop_token stop) noexcept
{
    try
    {
        if (stop.stop_requested())
            throw ErrorException(
                Error{"sessions_v2", "request", "cancelled", "Session cancellation was requested", {}, {}});
        checked_port(port_, event_port::Emit{"sessions_v2",
                                      event_port::Level::info,
                                      "request_start",
                                      {},
                                      {{"turn_id", id_}, {"delta_sequence", 1}, {"loop_id", input.loop_id}}});
        auto turn = input.execute_turn(
            input, [this, &input](const nlohmann::json& snapshot)
            { observe(snapshot, input.tool_definitions, input.tool_origins, input.enabled_extensions); },
            [this, &input](const nlohmann::json& messages)
            {
                std::lock_guard lock(mutex_);
                if (!input.intervention_messages.empty())
                {
                    const auto count = input.intervention_messages.size();
                    if (!messages.is_array() || messages.size() < count)
                        throw ErrorException(
                            Error{"sessions_v2",
                                  "start_request",
                                  "protocol_error",
                                  "Provider Request omitted the Session's applied user inputs",
                                  {},
                                  {}});
                    for (std::size_t index = 0; index < count; ++index)
                    {
                        const auto& expected = input.intervention_messages[index];
                        const auto& actual = messages.at(messages.size() - count + index);
                        if (!actual.is_object() || actual.value("role", "") != "user" ||
                            !actual.contains("content") || actual.at("content") != expected.second)
                            throw ErrorException(
                                Error{"sessions_v2",
                                      "start_request",
                                      "protocol_error",
                                      "Provider Request user input does not match the native Session FIFO",
                                      {{{"input_id", expected.first}}},
                                      {}});
                    }
                }
                request_messages_ = messages;
            },
            stop,
            [this, &input]()
            {
                response_started_.store(true, std::memory_order_release);
                checked_port(port_, event_port::Emit{
                    "sessions_v2",
                    event_port::Level::info,
                    "model_response_started",
                    {},
                    {{"turn_id", id_}, {"loop_id", input.loop_id}, {"proof", "token_or_tool_call"}}});
                for (const auto& [input_id, content] : input.intervention_messages)
                {
                    (void)content;
                    event_port::References refs;
                    refs.emplace_back(std::string("input_id"), std::string(input_id));
                    checked_port(port_, event_port::Emit{
                        "sessions_v2",
                        event_port::Level::info,
                        "user_message_request_accepted",
                        std::move(refs),
                        {{"input_id", input_id}, {"turn_id", id_}, {"loop_id", input.loop_id}}});
                }
            });
        std::lock_guard lock(mutex_);
        // Tool results may finish while the provider is still streaming.
        // Once the provider reports usage, always replace the request
        // estimate with that exact baseline; results_ is independently
        // estimated by usage() and is not part of the baseline.
        baseline_ = exact_context_usage_(turn.request.usage);
        exact_ = true;
        result_ = std::move(turn);
        done_ = true;
        emit_usage();
        if (input.retry_origin_turn_id != 0)
            checked_port(port_, event_port::Emit{"sessions_v2",
                                          event_port::Level::info,
                                          "request_retry_finished",
                                          {},
                                          {{"turn_id", id_},
                                           {"origin_turn_id", input.retry_origin_turn_id},
                                           {"attempt", input.retry_attempt},
                                           {"maximum", input.retry_maximum},
                                           {"loop_id", input.loop_id}}});
        checked_port(port_, event_port::Emit{"sessions_v2",
                                      event_port::Level::info,
                                      "request_finished",
                                      {},
                                      {{"turn_id", id_}, {"loop_id", input.loop_id}}});
        changed_.notify_all();
    }
    catch (...)
    {
        std::lock_guard lock(mutex_);
        error_ = std::current_exception();
        done_ = true;
        try
        {
            checked_port(port_, event_port::Emit{"sessions_v2",
                                          event_port::Level::error,
                                          "request_failed",
                                          {},
                                          {{"turn_id", id_},
                                           {"loop_id", input.loop_id},
                                           {"error", exception_error("request", error_)}}});
        }
        catch (...)
        {
            std::vector<Error> causes;
            causes.push_back(exception_error("request", error_));
            causes.push_back(exception_error("notify_request_failure", std::current_exception()));
            error_ = std::make_exception_ptr(ErrorException(Error{"sessions_v2",
                                                                  "notify_request_failure",
                                                                  "dependency_error",
                                                                  "Request failure notification failed",
                                                                  {},
                                                                  std::move(causes)}));
        }
        changed_.notify_all();
    }
}
StreamingRequestStatus StreamingTurn::status()
{
    std::lock_guard lock(mutex_);
    return locked_status();
}
bool StreamingTurn::retryable_failure()
{
    std::lock_guard lock(mutex_);
    // A response/tool may already have side effects. Never replay it.
    return done_ && error_ && !response_started_.load(std::memory_order_acquire) && queue_.empty() &&
           completed_ == 0;
}
StreamingRequestStatus StreamingTurn::wait()
{
    std::unique_lock lock(mutex_);
    changed_.wait(lock,
                  [this]
                  {
                      const auto head = next();
                      return error_ || done_ ||
                             (head != queue_.end() && head->second.ready && !head->second.running);
                  });
    return locked_status();
}
StreamingRequestStatus StreamingTurn::locked_status()
{
    check_error();
    StreamingRequestStatus status;
    status.turn_id = id_;
    status.model_finished = done_;
    status.tools_seen = queue_.size();
    status.tools_completed = completed_;
    if (const auto head = next(); head != queue_.end())
        status.next_tool = {
            {"tool_index", head->first}, {"tool_call", head->second.call}, {"ready", head->second.ready}};
    if (done_)
        for (const auto& [index, entry] : queue_)
            if (!entry.completed && !entry.running)
                status.ready_tools.push_back(
                    {{"tool_index", index}, {"tool_call", entry.call}, {"ready", entry.ready}});
    status.context_usage = usage();
    status.context_limit = limit_;
    status.checkpoint_exact = exact_;
    return status;
}
void StreamingTurn::stage_external_result(std::uint64_t id, std::uint64_t index, const std::string& call_id,
                                          const std::string& tool_name, nlohmann::json result)
{
    std::lock_guard lock(mutex_);
    check_error();
    require_id(id);
    auto head = next();
    if (head == queue_.end() || head->first != index || !head->second.ready || head->second.running ||
        head->second.completed)
        reject("External result requires the next ready tool", {{"turn_id", id}, {"tool_index", index}});
    auto& entry = head->second;
    const auto& call = entry.call;
    if (!call.is_object() || !call.contains("id") || !call.at("id").is_string() || call.at("id") != call_id ||
        call_id.empty() || !call.contains("function") || !call.at("function").is_object() ||
        !call.at("function").contains("name") || !call.at("function").at("name").is_string() ||
        call.at("function").at("name") != tool_name)
        reject("External result identity does not match ready tool call",
               {{"turn_id", id}, {"tool_index", index}, {"tool_call_id", call_id}, {"tool_name", tool_name}});
    if (!trusted_external_tool(tool_name) &&
        !(tool_name == "Execute" && !execute_extension_names(call).empty()))
        reject("Only registered external-control tools accept trusted external results",
               {{"tool_name", tool_name}});
    if (entry.external_result_staged)
        reject("External tool result has already been submitted", {{"tool_call_id", call_id}});
    if (!result.is_object() || result.size() != 2 || !result.contains("value") || !result.contains("error") ||
        (result.at("value").is_null() == result.at("error").is_null()))
        reject("External result must have exactly one non-null value or error", {{"tool_call_id", call_id}});
    // Validate the full error tree now, before approve_tool can reserve this call.
    const auto valid_error = [&](const auto& self, const nlohmann::json& e) -> bool
    {
        if (!e.is_object() || e.size() != 6 || !e.contains("source") || !e.at("source").is_string() ||
            !e.contains("operation") || !e.at("operation").is_string() || !e.contains("type") ||
            !e.at("type").is_string() || !e.contains("message") || !e.at("message").is_string() ||
            !e.contains("data") || !e.at("data").is_array() || !e.contains("causes") ||
            !e.at("causes").is_array())
            return false;
        for (const auto& cause : e.at("causes"))
            if (!self(self, cause))
                return false;
        return true;
    };
    if (!result.at("error").is_null() && !valid_error(valid_error, result.at("error")))
        reject("External result error must preserve the six-field error contract",
               {{"tool_call_id", call_id}});
    entry.external_call_id = call_id;
    entry.external_tool_name = tool_name;
    entry.external_result = std::move(result);
    entry.external_result_staged = true;
}
nlohmann::json StreamingTurn::reserve(std::uint64_t id, std::uint64_t index)
{
    std::lock_guard lock(mutex_);
    check_error();
    require_id(id);
    auto head = next();
    if (head == queue_.end() || head->first != index || !head->second.ready || head->second.running)
        reject("Only the next ready tool can be approved", {{"turn_id", id}, {"tool_index", index}});
    auto call = head->second.call;
    const auto& function = call.at("function");
    const auto& name = function.at("name").get_ref<const std::string&>();
    const auto external_names = execute_extension_names(call);
    const bool requires_stage = requires_staged_external_result(name) ||
        (name == "Execute" && !execute_mixes_extensions(call) &&
         std::any_of(external_names.begin(), external_names.end(), requires_staged_external_result));
    // Legacy Host callers may still submit a correlated conversation result.
    // The remote-executor path requires no stage for conversation-only calls.
    if (requires_stage || head->second.external_result_staged)
    {
        if (!head->second.external_result ||
            head->second.external_call_id != call.at("id").get<std::string>() ||
            head->second.external_tool_name != name)
            reject("Extension tool requires its matching trusted result before approval",
                   {{"turn_id", id}, {"tool_index", index}, {"tool_call_id", call.at("id")}});
    }
    head->second.running = true;
    return call;
}

std::vector<std::pair<std::uint64_t, nlohmann::json>>
StreamingTurn::batch_calls(std::uint64_t id, const std::vector<std::uint64_t>& indices)
{
    std::lock_guard lock(mutex_);
    check_error();
    require_id(id);
    if (!done_ || indices.empty() || indices.size() > 64)
        reject("Tool batch requires a finished provider response and 1..64 calls", {{"turn_id", id}});
    std::vector<std::pair<std::uint64_t, nlohmann::json>> calls;
    std::unordered_set<std::string> identities;
    auto cursor = queue_.begin();
    for (const auto index : indices)
    {
        while (cursor != queue_.end() && cursor->second.completed)
            ++cursor;
        if (cursor == queue_.end() || cursor->first != index || !cursor->second.ready ||
            cursor->second.running)
            reject("Tool batch must contain the next consecutive ready calls",
                   {{"turn_id", id}, {"tool_index", index}});
        const auto& call = cursor->second.call;
        if (!call.is_object() || !call.contains("id") || !call.at("id").is_string() ||
            call.at("id").get_ref<const std::string&>().empty() ||
            !identities.insert(call.at("id").get<std::string>()).second)
            reject("Tool batch contains a missing or duplicate provider call ID",
                   {{"turn_id", id}, {"tool_index", index}});
        calls.emplace_back(index, cursor->second.call);
        ++cursor;
    }
    return calls;
}
void StreamingTurn::reserve_batch(std::uint64_t id, const std::vector<std::uint64_t>& indices)
{
    std::lock_guard lock(mutex_);
    check_error();
    require_id(id);
    // Called after batch_calls validation, but revalidate atomically before mutation.
    if (!done_ || indices.empty())
        reject("Tool batch is not ready", {{"turn_id", id}});
    auto cursor = queue_.begin();
    for (const auto index : indices)
    {
        while (cursor != queue_.end() && cursor->second.completed)
            ++cursor;
        if (cursor == queue_.end() || cursor->first != index || !cursor->second.ready ||
            cursor->second.running)
            reject("Tool batch reservation is stale", {{"turn_id", id}, {"tool_index", index}});
        ++cursor;
    }
    for (const auto index : indices)
        queue_.at(index).running = true;
}
std::optional<nlohmann::json> StreamingTurn::consume_external_result(std::uint64_t index, const nlohmann::json& call)
{
    std::lock_guard lock(mutex_);
    auto& entry = queue_.at(index);
    if (!entry.running)
        reject("External result requires a reserved tool call",
               {{"turn_id", id_}, {"tool_index", index}});
    if (!entry.external_result_staged)
        return std::nullopt;
    if (!entry.external_result ||
        entry.external_call_id != call.at("id").get<std::string>() ||
        nlohmann::json(entry.external_tool_name) != call.at("function").at("name"))
        reject("External result cannot be consumed by a different tool call",
               {{"turn_id", id_}, {"tool_index", index}});
    auto result = std::move(*entry.external_result);
    entry.external_result.reset();
    return result;
}
void StreamingTurn::accept(std::uint64_t index, HandledToolCall&& handled)
{
    std::lock_guard lock(mutex_);
    auto& entry = queue_.at(index);
    entry.canonical = std::move(handled.tool_call);
    entry.result = std::move(handled.result_message);
    entry.running = false;
    entry.completed = true;
    results_.push_back(entry.result);
    ++completed_;
    changed_.notify_all();
    emit_usage();
    check_error();
}
void StreamingTurn::require_complete(std::uint64_t id)
{
    std::lock_guard lock(mutex_);
    check_error();
    require_id(id);
    if (!done_ || completed_ != queue_.size())
        reject("Request still has a model stream or pending tools", {{"turn_id", id},
                                                                     {"model_finished", done_},
                                                                     {"tools_seen", queue_.size()},
                                                                     {"tools_completed", completed_}});
}
nlohmann::json StreamingTurn::request_messages()
{
    std::lock_guard lock(mutex_);
    if (request_messages_.empty())
        throw std::logic_error("provider request messages are not prepared");
    return request_messages_;
}
TurnResult StreamingTurn::take_result()
{
    std::lock_guard lock(mutex_);
    return std::move(*result_);
}
nlohmann::json StreamingTurn::results()
{
    std::lock_guard lock(mutex_);
    auto results = nlohmann::json::array();
    for (const auto& [index, entry] : queue_)
    {
        (void)index;
        if (entry.completed)
            results.push_back(entry.result);
    }
    return results;
}
nlohmann::json StreamingTurn::canonical_calls()
{
    std::lock_guard lock(mutex_);
    auto calls = nlohmann::json::array();
    for (const auto& [index, entry] : queue_)
    {
        (void)index;
        calls.push_back(entry.canonical);
    }
    return calls;
}
nlohmann::json StreamingTurn::unresolved_calls()
{
    std::lock_guard lock(mutex_);
    auto calls = nlohmann::json::array();
    for (const auto& [index, entry] : queue_)
    {
        (void)index;
        if (entry.completed || !entry.call.is_object())
            continue;
        const auto id = entry.call.find("id");
        const auto function = entry.call.find("function");
        if (id == entry.call.end() || !id->is_string() || id->get_ref<const std::string&>().empty() ||
            function == entry.call.end() || !function->is_object())
            continue;
        const auto name = function->find("name");
        if (name == function->end() || !name->is_string() || name->get_ref<const std::string&>().empty())
            continue;
        // The tool snapshot already uses the standard canonical shape,
        // including provider-derived ID and schema-normalized arguments.
        if (entry.snapshot_call.is_object()
            && entry.snapshot_call.value("id", "") == id->get_ref<const std::string&>())
            calls.push_back(entry.snapshot_call);
        else
            calls.push_back(
                {{"id", *id}, {"type", "function"}, {"function", {{"name", *name}, {"arguments", "{}"}}}});
    }
    return calls;
}
} // namespace sessions_v2::detail

// Snapshot materialization stays with the sole streaming-turn runtime owner.

#include <algorithm>
#include <cmath>
#include <string>
#include <string_view>
#include <vector>

namespace sessions_v2::detail
{
    namespace
    {
        using nlohmann::json;

        const json* definition_for(
            std::string_view name,
            const json& definitions)
        {
            if (!definitions.is_array()) return nullptr;
            for (const auto& definition : definitions)
            {
                if (!definition.is_object()) continue;
                const auto function = definition.find("function");
                if (function == definition.end() || !function->is_object()) continue;
                const auto candidate = function->find("name");
                if (candidate == function->end() || !candidate->is_string()) continue;
                if (candidate->get_ref<const std::string&>() == name) return &definition;
            }
            return nullptr;
        }

        json parse_json_prefix(std::string_view input)
        {
            if (input.empty()) return json::object();

            json exact = json::parse(input, nullptr, false);
            if (!exact.is_discarded()) return exact;

            std::string repaired(input);
            std::vector<char> stack;
            bool in_string = false;
            bool escaped = false;

            for (const char value : input)
            {
                if (in_string)
                {
                    if (escaped)
                    {
                        escaped = false;
                        continue;
                    }
                    if (value == '\\')
                    {
                        escaped = true;
                        continue;
                    }
                    if (value == '"') in_string = false;
                    continue;
                }

                if (value == '"')
                {
                    in_string = true;
                    continue;
                }
                if (value == '{' || value == '[')
                {
                    stack.push_back(value);
                    continue;
                }
                if (value == '}' && !stack.empty() && stack.back() == '{')
                {
                    stack.pop_back();
                    continue;
                }
                if (value == ']' && !stack.empty() && stack.back() == '[')
                    stack.pop_back();
            }

            if (escaped) repaired.push_back('\\');
            if (in_string) repaired.push_back('"');

            auto last_non_space = [&]() -> char
            {
                for (auto it = repaired.rbegin(); it != repaired.rend(); ++it)
                    if (*it != ' ' && *it != '\t' && *it != '\r' && *it != '\n') return *it;
                return '\0';
            };

            const char tail = last_non_space();
            if (tail == ':') repaired += "null";
            else if (tail == ',' && !stack.empty())
            {
                if (stack.back() == '{') repaired += "\"__pending__\":null";
                else repaired += "null";
            }

            for (auto it = stack.rbegin(); it != stack.rend(); ++it)
                repaired.push_back(*it == '{' ? '}' : ']');

            json parsed = json::parse(repaired, nullptr, false);
            return parsed.is_discarded() ? json::object() : parsed;
        }

        json default_value(const json& schema);

        json materialize(const json& schema, const json* candidate)
        {
            if (!schema.is_object()) return candidate == nullptr ? json(nullptr) : *candidate;

            const auto enumeration = schema.find("enum");
            if (enumeration != schema.end() && enumeration->is_array() && !enumeration->empty())
            {
                if (candidate != nullptr)
                {
                    for (const auto& item : *enumeration)
                        if (item == *candidate) return *candidate;
                }
                return enumeration->front();
            }

            const auto type = schema.find("type");
            const std::string_view expected = type != schema.end() && type->is_string()
                ? std::string_view(type->get_ref<const std::string&>())
                : std::string_view{};

            if (expected == "object" || (expected.empty() && schema.contains("properties")))
            {
                const json* source = candidate != nullptr && candidate->is_object() ? candidate : nullptr;
                json result = json::object();
                const auto properties = schema.find("properties");
                const auto required = schema.find("required");

                if (properties != schema.end() && properties->is_object())
                {
                    for (auto item = properties->begin(); item != properties->end(); ++item)
                    {
                        const bool present = source != nullptr && source->contains(item.key());
                        bool needed = false;
                        if (required != schema.end() && required->is_array())
                        {
                            needed = std::any_of(required->begin(), required->end(), [&](const json& value)
                            {
                                return value.is_string() && value.get_ref<const std::string&>() == item.key();
                            });
                        }
                        if (!present && !needed) continue;
                        const json* value = present ? &source->at(item.key()) : nullptr;
                        result[item.key()] = materialize(item.value(), value);
                    }
                }

                const auto additional = schema.find("additionalProperties");
                const bool allow_extra = additional == schema.end()
                    || !additional->is_boolean()
                    || additional->get<bool>();
                if (allow_extra && source != nullptr)
                {
                    for (auto item = source->begin(); item != source->end(); ++item)
                        if (!result.contains(item.key())) result[item.key()] = item.value();
                }
                return result;
            }

            if (expected == "array")
            {
                json result = json::array();
                const auto items = schema.find("items");
                if (candidate != nullptr && candidate->is_array())
                {
                    for (const auto& value : *candidate)
                        result.push_back(items != schema.end() ? materialize(*items, &value) : value);
                }
                const auto minimum = schema.find("minItems");
                const std::size_t min_items = minimum != schema.end()
                    && minimum->is_number_integer()
                    && minimum->get<std::int64_t>() >= 0
                    ? static_cast<std::size_t>(minimum->get<std::int64_t>())
                    : 0;
                while (result.size() < min_items)
                    result.push_back(items != schema.end() ? default_value(*items) : json(nullptr));
                return result;
            }

            if (expected == "string")
            {
                if (candidate != nullptr && candidate->is_string()) return *candidate;
                const auto minimum = schema.find("minLength");
                const std::size_t length = minimum != schema.end()
                    && minimum->is_number_integer()
                    && minimum->get<std::int64_t>() >= 0
                    ? static_cast<std::size_t>(minimum->get<std::int64_t>())
                    : 0;
                return std::string(length, ' ');
            }
            if (expected == "integer")
            {
                if (candidate != nullptr && (candidate->is_number_integer() || candidate->is_number_unsigned())) return *candidate;
                const auto minimum = schema.find("minimum");
                return minimum != schema.end() && minimum->is_number() ? json(static_cast<std::int64_t>(std::ceil(minimum->get<double>()))) : json(0);
            }
            if (expected == "number")
            {
                if (candidate != nullptr && candidate->is_number()) return *candidate;
                const auto minimum = schema.find("minimum");
                return minimum != schema.end() && minimum->is_number() ? *minimum : json(0);
            }
            if (expected == "boolean")
                return candidate != nullptr && candidate->is_boolean() ? *candidate : json(false);
            if (expected == "null") return nullptr;

            return candidate == nullptr ? json(nullptr) : *candidate;
        }

        json default_value(const json& schema)
        {
            const auto value = schema.is_object() ? schema.find("default") : schema.end();
            if (schema.is_object() && value != schema.end()) return *value;
            return materialize(schema, nullptr);
        }

        json parsed_arguments(const json& function)
        {
            const auto arguments = function.find("arguments");
            if (arguments == function.end()) return json::object();
            if (arguments->is_object() || arguments->is_array()) return *arguments;
            if (!arguments->is_string()) return json::object();
            return parse_json_prefix(arguments->get_ref<const std::string&>());
        }
    }

    std::optional<nlohmann::json> parse_tool_snapshot(
        const nlohmann::json& streamed_call,
        const nlohmann::json& tool_definitions,
        std::uint64_t tool_index)
    {
        if (!streamed_call.is_object()) return std::nullopt;
        const auto function = streamed_call.find("function");
        if (function == streamed_call.end() || !function->is_object()) return std::nullopt;
        const auto name = function->find("name");
        if (name == function->end() || !name->is_string() || name->get_ref<const std::string&>().empty())
            return std::nullopt;

        const auto* definition = definition_for(name->get_ref<const std::string&>(), tool_definitions);
        if (definition == nullptr) return std::nullopt;
        const auto& parameters = definition->at("function").at("parameters");

        const auto raw_arguments = parsed_arguments(*function);
        const auto arguments = materialize(parameters, &raw_arguments);

        std::string id = "snapshot-" + std::to_string(tool_index);
        const auto source_id = streamed_call.find("id");
        if (source_id != streamed_call.end() && source_id->is_string()
            && !source_id->get_ref<const std::string&>().empty())
            id = source_id->get<std::string>();

        return nlohmann::json{
            {"id", std::move(id)},
            {"type", "function"},
            {"function", {
                {"name", name->get<std::string>()},
                {"arguments", arguments.dump()}
            }}
        };
    }
}
