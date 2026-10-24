#include "streaming_turn.h"
#include <tool/tool_snapshot_parser.h>
#include <context/context.h>
#include <model_protocol>
#include <error/error.shared_leaf.h>
#include <error/event_port.h>
#include <event_port>

#include <stdexcept>

namespace sessions_v2::detail
{
    namespace
    {
        [[noreturn]] void reject(const char* message, nlohmann::json&& data)
        {
            throw ErrorException(Error{"sessions_v2", "tool_control", "validation_error", message, {std::move(data)}, {}});
        }

    }

    StreamingTurn::StreamingTurn(TurnInput&& input, std::uint64_t id, std::uint64_t baseline,
        std::uint64_t limit, std::stop_token close_token)
        : id_(id), baseline_(baseline), limit_(limit),
          model_([this, input = std::move(input)](std::stop_token stop) mutable { run(std::move(input), stop); })
    {
        close_callback_.emplace(
            close_token,
            std::function<void()>([this] { model_.request_stop(); }));
    }

    StreamingTurn::~StreamingTurn() { cancel(); }
    void StreamingTurn::cancel() noexcept
    {
        model_.request_stop();
        if (model_.joinable()) model_.join();
    }
    void StreamingTurn::check_error() { if (error_) std::rethrow_exception(error_); }
    void StreamingTurn::require_id(std::uint64_t id)
    {
        if (id != id_) reject("Turn id is stale", {{"turn_id", id}, {"active_turn_id", id_}});
    }
    StreamingTurn::Queue::iterator StreamingTurn::next()
    {
        auto head = queue_.begin();
        while (head != queue_.end() && head->second.completed) ++head;
        // A later index can arrive first. Wait for the missing head while streaming.
        if (!done_ && head != queue_.end() && head->first != completed_) return queue_.end();
        return head;
    }
    std::uint64_t StreamingTurn::usage()
    {
        const auto estimate = results_.empty() ? 0 : model_protocol::context_usage::estimate(nlohmann::json{{"messages", results_}});
        return checked_add(baseline_, estimate);
    }
    void StreamingTurn::emit_usage()
    {
        checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "context_usage", {},
            {{"turn_id", id_}, {"used", usage()}, {"limit", limit_},
                {"checkpoint", baseline_}, {"checkpoint_exact", exact_}, {"tools_completed", completed_}}});
    }
    void StreamingTurn::observe(
        const nlohmann::json& snapshot,
        const nlohmann::json& tool_definitions,
        const nlohmann::json& tool_origins)
    {
        std::lock_guard lock(mutex_);
        for (const auto& item : snapshot)
        {
            const auto index = item.at("tool_index").get<std::uint64_t>();
            auto& entry = queue_[index];
            const auto& next_call = item.at("tool_call");
            const bool next_ready = item.at("ready").get<bool>();
            const bool call_changed = entry.call != next_call;
            if (call_changed)
            {
                entry.call = next_call;
            }

            const auto projected = parse_tool_snapshot(entry.call, tool_definitions, index);
            const auto event_origin = [&](const nlohmann::json& tool_call) -> nlohmann::json {
                if (!tool_call.is_object() || !tool_call.contains("function")
                    || !tool_call.at("function").is_object()) return nullptr;
                const auto& function = tool_call.at("function");
                if (!function.contains("name") || !function.at("name").is_string()) return nullptr;
                const auto it = tool_origins.find(function.at("name").get_ref<const std::string&>());
                return it == tool_origins.end() ? nlohmann::json(nullptr) : *it;
            };
            if (projected && (entry.snapshot_call != *projected || entry.snapshot_ready != next_ready))
            {
                entry.snapshot_call = *projected;
                entry.snapshot_ready = next_ready;
                nlohmann::json data{{"turn_id", id_}, {"tool_index", index}, {"tool_call", entry.snapshot_call},
                    {"ready", next_ready}};
                const auto origin = event_origin(entry.snapshot_call);
                if (!origin.is_null()) data["origin"] = origin;
                checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "tool_snapshot", {},
                    std::move(data)});
            }
            if (!entry.ready && next_ready)
            {
                entry.ready = true;
                nlohmann::json data{{"turn_id", id_}, {"tool_index", index}, {"tool_call", entry.call}};
                const auto origin = event_origin(entry.call);
                if (!origin.is_null()) data["origin"] = origin;
                checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "tool_ready", {},
                    std::move(data)});
            }
        }
        changed_.notify_all();
    }
    void StreamingTurn::run(TurnInput&& input, std::stop_token stop) noexcept
    {
        try
        {
            if (stop.stop_requested())
                throw ErrorException(Error{"sessions_v2", "request", "cancelled",
                    "Session cancellation was requested", {}, {}});
            checked_port(event_port::Emit{
                "sessions_v2",
                event_port::Level::info,
                "request_start",
                {},
                {{"turn_id", id_}, {"delta_sequence", 1}}
            });
            auto turn = run_turn(input.credential_signature, input.endpoint, input.model_id,
                input.selected_provider, input.compaction_prompt, input.context_prompt, input.session_current,
                input.tool_definitions, input.compact, input.history,
                [this, &input](const nlohmann::json& snapshot) {
                    observe(snapshot, input.tool_definitions, input.tool_origins);
                },
                [this, &input](const nlohmann::json& messages)
                {
                    std::lock_guard lock(mutex_);
                    if (!input.intervention_messages.empty())
                    {
                        const auto count = input.intervention_messages.size();
                        if (!messages.is_array() || messages.size() < count)
                            throw ErrorException(Error{"sessions_v2", "start_request", "protocol_error",
                                "Provider Request omitted the Session's applied user inputs", {}, {}});
                        for (std::size_t index = 0; index < count; ++index)
                        {
                            const auto& expected = input.intervention_messages[index];
                            const auto& actual = messages.at(messages.size() - count + index);
                            if (!actual.is_object() || actual.value("role", "") != "user"
                                || !actual.contains("content") || actual.at("content") != expected.second)
                                throw ErrorException(Error{"sessions_v2", "start_request", "protocol_error",
                                    "Provider Request user input does not match the native Session FIFO",
                                    {{{"input_id", expected.first}}}, {}});
                        }
                    }
                    request_messages_ = messages;
                },
                stop, input.request_options, input.request_protocol,
                input.workspace_path, input.image_enabled,
                [this, &input]()
                {
                    for (const auto& [input_id, content] : input.intervention_messages)
                    {
                        (void)content;
                        event_port::References refs;
                        refs.emplace_back(std::string("input_id"), std::string(input_id));
                        checked_port(event_port::Emit{"sessions_v2", event_port::Level::info,
                            "user_message_request_accepted", std::move(refs),
                            {{"input_id", input_id}, {"turn_id", id_}}});
                    }
                });
            std::lock_guard lock(mutex_);
            if (completed_ == 0)
            {
                baseline_ = exact_context_usage(turn.request.usage);
                exact_ = true;
            }
            result_ = std::move(turn);
            done_ = true;
            emit_usage();
            checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "request_finished", {}, {{"turn_id", id_}}});
            changed_.notify_all();
        }
        catch (...)
        {
            std::lock_guard lock(mutex_);
            error_ = std::current_exception();
            done_ = true;
            try
            {
                checked_port(event_port::Emit{"sessions_v2", event_port::Level::error, "request_failed", {},
                    {{"turn_id", id_}, {"error", exception_error("request", error_)}}});
            }
            catch (...)
            {
                std::vector<Error> causes;
                causes.push_back(exception_error("request", error_));
                causes.push_back(exception_error("notify_request_failure", std::current_exception()));
                error_ = std::make_exception_ptr(ErrorException(Error{
                    "sessions_v2", "notify_request_failure", "dependency_error",
                    "Request failure notification failed", {}, std::move(causes)}));
            }
            changed_.notify_all();
        }
    }
    StreamingRequestStatus StreamingTurn::status()
    {
        std::lock_guard lock(mutex_);
        return locked_status();
    }
    StreamingRequestStatus StreamingTurn::wait()
    {
        std::unique_lock lock(mutex_);
        changed_.wait(lock, [this]
        {
            const auto head = next();
            return error_ || done_ || (head != queue_.end() && head->second.ready && !head->second.running);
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
            status.next_tool = {{"tool_index", head->first}, {"tool_call", head->second.call}, {"ready", head->second.ready}};
        status.context_usage = usage();
        status.context_limit = limit_;
        status.checkpoint_exact = exact_;
        return status;
    }
    void StreamingTurn::stage_external_result(std::uint64_t id, std::uint64_t index,
        const std::string& call_id, const std::string& tool_name, nlohmann::json result)
    {
        std::lock_guard lock(mutex_);
        check_error();
        require_id(id);
        auto head = next();
        if (head == queue_.end() || head->first != index || !head->second.ready
            || head->second.running || head->second.completed)
            reject("External result requires the next ready tool", {{"turn_id", id}, {"tool_index", index}});
        auto& entry = head->second;
        const auto& call = entry.call;
        if (!call.is_object() || !call.contains("id") || !call.at("id").is_string()
            || call.at("id") != call_id || call_id.empty()
            || !call.contains("function") || !call.at("function").is_object()
            || !call.at("function").contains("name")
            || !call.at("function").at("name").is_string()
            || call.at("function").at("name") != tool_name)
            reject("External result identity does not match ready tool call",
                {{"turn_id", id}, {"tool_index", index}, {"tool_call_id", call_id}, {"tool_name", tool_name}});
        if (tool_name != "ExtensionDeploy" && tool_name != "ExtensionList" && tool_name != "ExtensionOpen")
            reject("Only extension tools accept trusted external results", {{"tool_name", tool_name}});
        if (entry.external_result_staged)
            reject("External tool result has already been submitted", {{"tool_call_id", call_id}});
        if (!result.is_object() || result.size() != 2 || !result.contains("value")
            || !result.contains("error") || (result.at("value").is_null() == result.at("error").is_null()))
            reject("External result must have exactly one non-null value or error",
                {{"tool_call_id", call_id}});
        // Validate the full error tree now, before approve_tool can reserve this call.
        const auto valid_error = [&](const auto& self, const nlohmann::json& e) -> bool
        {
            if (!e.is_object() || e.size() != 6 || !e.contains("source") || !e.at("source").is_string()
                || !e.contains("operation") || !e.at("operation").is_string()
                || !e.contains("type") || !e.at("type").is_string()
                || !e.contains("message") || !e.at("message").is_string()
                || !e.contains("data") || !e.at("data").is_array()
                || !e.contains("causes") || !e.at("causes").is_array()) return false;
            for (const auto& cause : e.at("causes")) if (!self(self, cause)) return false;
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
        if (name == "ExtensionDeploy" || name == "ExtensionList" || name == "ExtensionOpen")
        {
            if (!head->second.external_result
                || head->second.external_call_id != call.at("id").get<std::string>()
                || head->second.external_tool_name != name)
                reject("Extension tool requires its matching trusted result before approval",
                    {{"turn_id", id}, {"tool_index", index}, {"tool_call_id", call.at("id")}});
        }
        head->second.running = true;
        return call;
    }
    nlohmann::json StreamingTurn::consume_external_result(std::uint64_t index, const nlohmann::json& call)
    {
        std::lock_guard lock(mutex_);
        auto& entry = queue_.at(index);
        if (!entry.running || !entry.external_result
            || entry.external_call_id != call.at("id").get<std::string>()
            || entry.external_tool_name != call.at("function").at("name").get<std::string>())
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
                {"model_finished", done_}, {"tools_seen", queue_.size()}, {"tools_completed", completed_}});
    }
    nlohmann::json StreamingTurn::request_messages()
    {
        std::lock_guard lock(mutex_);
        if (request_messages_.empty())
            throw std::logic_error("provider request messages are not prepared");
        return request_messages_;
    }
    void StreamingTurn::rebase_usage_checkpoint(std::uint64_t checkpoint)
    {
        std::lock_guard lock(mutex_);
        baseline_ = checkpoint;
        exact_ = false;
        emit_usage();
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
            if (entry.completed) results.push_back(entry.result);
        }
        return results;
    }
    nlohmann::json StreamingTurn::canonical_calls()
    {
        std::lock_guard lock(mutex_);
        auto calls = nlohmann::json::array();
        for (const auto& [index, entry] : queue_) { (void)index; calls.push_back(entry.canonical); }
        return calls;
    }
    nlohmann::json StreamingTurn::unresolved_calls()
    {
        std::lock_guard lock(mutex_);
        auto calls = nlohmann::json::array();
        for (const auto& [index, entry] : queue_)
        {
            (void)index;
            if (entry.completed || !entry.call.is_object()) continue;
            const auto id = entry.call.find("id");
            const auto function = entry.call.find("function");
            if (id == entry.call.end() || !id->is_string()
                || id->get_ref<const std::string&>().empty()
                || function == entry.call.end() || !function->is_object())
                continue;
            const auto name = function->find("name");
            if (name == function->end() || !name->is_string()
                || name->get_ref<const std::string&>().empty())
                continue;
            // The tool snapshot already uses the standard canonical shape,
            // including provider-derived ID and schema-normalized arguments.
            if (entry.snapshot_call.is_object()
                && entry.snapshot_call.value("id", "") == *id)
                calls.push_back(entry.snapshot_call);
            else
                calls.push_back({
                    {"id", *id}, {"type", "function"},
                    {"function", {{"name", *name}, {"arguments", "{}"}}}
                });
        }
        return calls;
    }
}
