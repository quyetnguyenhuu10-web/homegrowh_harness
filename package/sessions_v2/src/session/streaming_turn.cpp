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
        const nlohmann::json& tool_definitions)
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
            if (projected && (entry.snapshot_call != *projected || entry.snapshot_ready != next_ready))
            {
                entry.snapshot_call = *projected;
                entry.snapshot_ready = next_ready;
                checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "tool_snapshot", {},
                    {{"turn_id", id_}, {"tool_index", index}, {"tool_call", entry.snapshot_call},
                        {"ready", next_ready}}});
            }
            if (!entry.ready && next_ready)
            {
                entry.ready = true;
                checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "tool_ready", {},
                    {{"turn_id", id_}, {"tool_index", index}, {"tool_call", entry.call}}});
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
                [this, &input](const nlohmann::json& snapshot) { observe(snapshot, input.tool_definitions); },
                [this](const nlohmann::json& messages)
                {
                    std::lock_guard lock(mutex_);
                    request_messages_ = messages;
                },
                stop, input.request_options, input.request_protocol,
                input.workspace_path, input.image_enabled);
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
    nlohmann::json StreamingTurn::reserve(std::uint64_t id, std::uint64_t index)
    {
        std::lock_guard lock(mutex_);
        check_error();
        require_id(id);
        auto head = next();
        if (head == queue_.end() || head->first != index || !head->second.ready || head->second.running)
            reject("Only the next ready tool can be approved", {{"turn_id", id}, {"tool_index", index}});
        auto call = head->second.call;
        head->second.running = true;
        return call;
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
