#include "turn.h"
#include "request.compaction.support_public.h"
#include <session/session_internal.h>
#include <session/streaming_turn.h>
#include <session_request.contract.h>
#include <session_v2>
#include <context/checked_add.h>
#include <context/exact_context_usage.h>
#include <context/should_compact.h>
#include <context/tool_result_projection.h>
#include <util/reset_current_messages.h>
#include <tool/mcp_catalog.h>
#include <request/emit_request_payload.h>
#include <error/error.shared_leaf.h>
#include <model_protocol>
#include <event_port>
#include <secrets>
#include <nlohmann/json.hpp>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <exception>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>



namespace sessions_v2
{
CompactionResult compact_history(const std::string& credential_signature,
                                 sessions_v2::TransportProvider selected_provider,
                                 const std::string& endpoint, const std::string& model_id,
                                 std::string_view compaction_prompt, const nlohmann::json& history,
                                 sessions_v2::EventSink summary_sink, const nlohmann::json& request_options,
                                 const nlohmann::json& request_protocol, std::string_view loop_id)
{
    secrets::SecureSecretResult api_key = secrets::resolve_secure(credential_signature);
    if (api_key.error)
    {
        throw ErrorException(detail::dependency_error("compaction", "Credential could not be resolved",
                                                      std::move(*api_key.error)));
    }
    auto response = detail::compact_history_with_key(
        selected_provider,
        {&model_protocol::endpoint_client::request, &model_protocol::context_usage::evaluate,
         &model_protocol::history::convert},
        endpoint, model_id, api_key.value->view(), compaction_prompt, history,
        summary_sink, request_options, request_protocol, false, loop_id);
    if (response.error)
    {
        throw ErrorException(
            detail::dependency_error("compaction", "Provider compaction could not be completed",
                                     detail::convert_error<Error>(std::move(*response.error))));
    }
    return std::move(*response.value);
}

CompactionResult request(const std::string& credential_signature,
                         sessions_v2::TransportProvider selected_provider, const std::string& endpoint,
                         const std::string& model_id, std::string_view compaction_prompt,
                         std::string_view context_prompt, const nlohmann::json& session_current,
                         const nlohmann::json& tool_definitions, bool compact, const nlohmann::json& history,
                         sessions_v2::EventSink response_sink, sessions_v2::EventSink summary_sink,
                         CompactionResponse* compaction_response,
                         const std::function<void(const nlohmann::json&)>& on_messages,
                         const nlohmann::json& request_options, const nlohmann::json& request_protocol,
                         const std::filesystem::path& workspace_path, bool image_enabled,
                         std::string_view loop_id, bool transcript, detail::RequestDispatch* dispatch)
{
    secrets::SecureSecretResult api_key = secrets::resolve_secure(credential_signature);
    if (api_key.error)
    {
        throw ErrorException(detail::dependency_error("request", "Credential could not be resolved",
                                                      std::move(*api_key.error)));
    }

    auto response = detail::request_with_key(selected_provider,
                                             {&model_protocol::endpoint_client::request,
                                              &model_protocol::context_usage::evaluate,
                                              &model_protocol::history::convert},
                                             endpoint, model_id, api_key.value->view(),
                                             compaction_prompt, session_current, tool_definitions, history,
                                             response_sink, compact, summary_sink, compaction_response,
                                             on_messages, context_prompt, request_options, request_protocol,
                                             workspace_path, image_enabled, loop_id, transcript, dispatch);
    if (response.error)
    {
        throw ErrorException(
            detail::dependency_error("request", "Provider request could not be completed",
                                     detail::convert_error<Error>(std::move(*response.error))));
    }
    return std::move(*response.value);
}
} // namespace sessions_v2

namespace sessions_v2::detail
{
// The concrete provider/request entry continues to satisfy the optional
// test port at compile time, without coupling the declaration to this owner.
static_assert(std::is_same_v<RequestRunner, decltype(&sessions_v2::request)>);
namespace
{


enum class ResponseCheckpoint
{
    none,
    reasoning,
    content,
    tool
};

struct ResponseAccumulator
{
    ResponseCheckpoint checkpoint = ResponseCheckpoint::none;
    std::string reasoning;
    std::string content;
    nlohmann::json output_items = nlohmann::json::array();
};

event_port::References stream_references(const std::string& stream_id, std::string_view loop_id)
{
    event_port::References references;
    std::string type = "stream_id";
    std::string value = stream_id;
    references.emplace_back(std::move(type), std::move(value));
    if (!loop_id.empty())
        references.emplace_back(std::string("loop_id"), std::string(loop_id));
    return references;
}

struct PortSinkContext
{
    const EventPortCapabilities* port = nullptr;
    const std::string* stream_id = nullptr;
    const char* phase = nullptr;
    bool* finished = nullptr;
    ToolStreamParser* tool_parser = nullptr;
    std::uint64_t delta_sequence = 0;
    const std::function<void(const nlohmann::json&)>* on_tools = nullptr;
    const std::function<void()>* on_provider_response = nullptr;
    bool provider_response_observed = false;
    bool defer_until_request_proof = false;
    // Do not expose provider SSE until output evidence proves the model
    // actually responded. Buffered bytes preserve their original order.
    std::vector<std::string> awaiting_model_output;
    std::size_t awaiting_model_bytes = 0;
    ResponseAccumulator response;
    const nlohmann::json* request_protocol = nullptr;
    std::string_view loop_id;
    // Capture the actual summary lifetime before its events are held
    // for the subsequent request's native model-output proof.
    std::optional<std::chrono::steady_clock::time_point> summary_started;
    std::optional<std::int64_t> summary_started_at_ms;
    std::optional<std::int64_t> summary_duration_ms;
};

void begin_summary_timing(PortSinkContext& context)
{
    context.summary_started_at_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                                        std::chrono::system_clock::now().time_since_epoch())
                                        .count();
    context.summary_started = std::chrono::steady_clock::now();
}

nlohmann::json summary_start_data(const PortSinkContext& context)
{
    nlohmann::json data = {{"phase", "summary"}};
    if (context.summary_started_at_ms)
        data["started_at_ms"] = *context.summary_started_at_ms;
    return data;
}

nlohmann::json summary_finish_data(const PortSinkContext& context)
{
    nlohmann::json data = {{"phase", "summary"}};
    if (context.summary_duration_ms)
        data["duration_ms"] = *context.summary_duration_ms;
    return data;
}

event_port::EventPtr publish_port_event(const PortSinkContext& context, event_port::Level level,
                                        std::string&& type, nlohmann::json&& data)
{
    return sessions_v2::detail::checked_port(*context.port,
        event_port::Emit{"provider", level, std::move(type),
                         stream_references(*context.stream_id, context.loop_id), std::move(data)});
}

ResponseCheckpoint collect_response_delta(PortSinkContext& context, std::string_view raw)
{
    if (raw.empty() || raw == "[DONE]")
        return ResponseCheckpoint::none;

    const nlohmann::json payload = nlohmann::json::parse(raw, nullptr, false);
    if (!payload.is_object())
        return ResponseCheckpoint::none;

    // Each completed output_item is a durable provider-owned record.
    // response.completed.output may be empty or omit fields carried by
    // earlier output_item.done packets (including encrypted reasoning).
    // Reconcile by native identity; output_index can be absent on
    // output_item.done, so positional replacement is not sufficient.
    if (payload.value("type", "") == "response.completed" && payload.contains("response") &&
        payload["response"].is_object())
    {
        const auto& completed = payload["response"];
        if (completed.value("status", "") == "completed" && completed.contains("output") &&
            completed["output"].is_array())
        {
            const auto& output = completed["output"];
            if (!output.empty())
            {
                const auto& previous = context.response.output_items;
                std::vector<bool> matched(previous.size(), false);
                nlohmann::json merged = nlohmann::json::array();
                for (std::size_t index = 0; index < output.size(); ++index)
                {
                    const auto& terminal = output[index];
                    std::size_t match = previous.size();
                    if (terminal.is_object())
                    {
                        for (std::size_t pos = 0; pos < previous.size(); ++pos)
                        {
                            if (matched[pos] || !previous[pos].is_object() ||
                                previous[pos].value("type", "") != terminal.value("type", ""))
                                continue;
                            if (previous[pos].contains("id") && terminal.contains("id") &&
                                previous[pos].at("id") == terminal.at("id"))
                            {
                                match = pos;
                                break;
                            }
                            if (previous[pos].contains("call_id") && terminal.contains("call_id") &&
                                previous[pos].at("call_id") == terminal.at("call_id"))
                            {
                                match = pos;
                                break;
                            }
                        }
                        if (match == previous.size() && index < previous.size() && !matched[index] &&
                            previous[index].is_object() &&
                            previous[index].value("type", "") == terminal.value("type", "") &&
                            !(previous[index].contains("id") && terminal.contains("id") &&
                              previous[index].at("id") != terminal.at("id")))
                            match = index;
                    }
                    if (match == previous.size())
                    {
                        merged.push_back(terminal);
                        continue;
                    }
                    matched[match] = true;
                    auto native = previous[match];
                    for (auto it = terminal.begin(); it != terminal.end(); ++it)
                        if (!native.contains(it.key()))
                            native[it.key()] = it.value();
                    merged.push_back(std::move(native));
                }
                for (std::size_t pos = 0; pos < previous.size(); ++pos)
                    if (!matched[pos] && previous[pos].is_object())
                        merged.push_back(previous[pos]);
                context.response.output_items = std::move(merged);
            }
        }
    }
    else if (payload.value("type", "") == "response.output_item.done" && payload.contains("item") &&
             payload["item"].is_object())
    {
        // Some Responses-compatible providers omit output_index on
        // item.done. Do not discard the original opaque item (notably
        // reasoning.encrypted_content and assistant phase).
        const auto indexed = payload.contains("output_index") && payload["output_index"].is_number_unsigned();
        const auto index =
            indexed ? payload["output_index"].get<std::size_t>() : context.response.output_items.size();
        if (index < 4096)
        {
            while (context.response.output_items.size() <= index)
                context.response.output_items.push_back(nullptr);
            context.response.output_items[index] = payload["item"];
        }
    }

    if (context.request_protocol != nullptr && !context.request_protocol->empty())
    {
        const auto& schema = context.request_protocol->at("request");
        if (schema.contains("stream_content") || schema.contains("stream_reasoning"))
        {
            const bool has_tool = context.tool_parser != nullptr && context.tool_parser->is_tool_event(raw);
            const auto append = [&](const char* selector, std::string& destination) -> bool
            {
                if (!schema.contains(selector))
                    return false;
                const auto& field = schema.at(selector);
                if (!field.is_object() || !field.contains("path") || !field.at("path").is_array())
                    throw std::invalid_argument("Invalid stream field selector");
                if (field.contains("type") && payload.value("type", "") != field.at("type"))
                    return false;
                const nlohmann::json* selected = &payload;
                for (const auto& step : field.at("path"))
                {
                    if (step.is_string() && selected->is_object())
                    {
                        const auto found = selected->find(step.get<std::string>());
                        if (found == selected->end())
                            return false;
                        selected = &*found;
                    }
                    else if (step.is_number_unsigned() && selected->is_array() &&
                             step.get<std::size_t>() < selected->size())
                        selected = &(*selected)[step.get<std::size_t>()];
                    else
                        return false;
                }
                if (!selected->is_string() || selected->get_ref<const std::string&>().empty())
                    return false;
                destination += selected->get_ref<const std::string&>();
                return true;
            };
            if (append("stream_content", context.response.content))
                return ResponseCheckpoint::content;
            if (has_tool)
                return ResponseCheckpoint::tool;
            if (append("stream_reasoning", context.response.reasoning))
                return ResponseCheckpoint::reasoning;
            return ResponseCheckpoint::none;
        }
    }

    const auto choices = payload.find("choices");
    if (choices == payload.end() || !choices->is_array())
        return ResponseCheckpoint::none;

    bool has_reasoning = false;
    bool has_content = false;
    const bool has_tool = context.tool_parser != nullptr && context.tool_parser->is_tool_event(raw);
    for (const auto& choice : *choices)
    {
        if (!choice.is_object())
            continue;
        const auto delta = choice.find("delta");
        if (delta == choice.end() || !delta->is_object())
            continue;

        const auto reasoning_content = delta->find("reasoning_content");
        if (reasoning_content != delta->end() && reasoning_content->is_string() &&
            !reasoning_content->get_ref<const std::string&>().empty())
        {
            context.response.reasoning += reasoning_content->get_ref<const std::string&>();
            has_reasoning = true;
        }
        else
        {
            const auto reasoning = delta->find("reasoning");
            if (reasoning != delta->end() && reasoning->is_string() &&
                !reasoning->get_ref<const std::string&>().empty())
            {
                context.response.reasoning += reasoning->get_ref<const std::string&>();
                has_reasoning = true;
            }
        }

        const auto content = delta->find("content");
        if (content != delta->end() && content->is_string() &&
            !content->get_ref<const std::string&>().empty())
        {
            context.response.content += content->get_ref<const std::string&>();
            has_content = true;
        }
    }

    if (has_content)
        return ResponseCheckpoint::content;
    if (has_tool)
        return ResponseCheckpoint::tool;
    if (has_reasoning)
        return ResponseCheckpoint::reasoning;
    return ResponseCheckpoint::none;
}

void publish_snapshot(PortSinkContext& context, ResponseCheckpoint checkpoint)
{
    if (std::string_view(context.phase) == "summary")
    {
        if (context.response.content.empty())
            return;
        nlohmann::json data = {
            {"phase", "summary"}, {"response", "summary"}, {"content", context.response.content}};
        if (context.summary_duration_ms)
            data["duration_ms"] = *context.summary_duration_ms;
        publish_port_event(context, event_port::Level::info, "summary_snapshot", std::move(data));
        return;
    }

    switch (checkpoint)
    {
    case ResponseCheckpoint::reasoning:
        if (!context.response.reasoning.empty())
        {
            publish_port_event(context, event_port::Level::info, "reasoning_snapshot",
                               nlohmann::json{{"phase", context.phase},
                                              {"response", "reasoning"},
                                              {"reasoning", context.response.reasoning}});
        }
        break;
    case ResponseCheckpoint::content:
        if (!context.response.content.empty())
        {
            publish_port_event(context, event_port::Level::info, "content_snapshot",
                               nlohmann::json{{"phase", context.phase},
                                              {"response", "content"},
                                              {"content", context.response.content}});
        }
        break;
    case ResponseCheckpoint::tool:
    case ResponseCheckpoint::none:
        break;
    }
}

void flush_response_snapshot(PortSinkContext& context)
{
    if (std::string_view(context.phase) == "summary")
    {
        publish_snapshot(context, ResponseCheckpoint::content);
        return;
    }
    publish_snapshot(context, context.response.checkpoint);
}

bool nonempty_stream_field(const nlohmann::json& payload, const nlohmann::json& schema, const char* selector)
{
    if (!schema.contains(selector))
        return false;
    const auto& field = schema.at(selector);
    if (!field.is_object() || !field.contains("path") || !field.at("path").is_array())
        throw std::invalid_argument("Invalid stream field selector");
    if (field.contains("type") && payload.value("type", "") != field.at("type"))
        return false;
    const nlohmann::json* selected = &payload;
    for (const auto& step : field.at("path"))
    {
        if (step.is_string() && selected->is_object())
        {
            const auto found = selected->find(step.get<std::string>());
            if (found == selected->end())
                return false;
            selected = &*found;
        }
        else if (step.is_number_unsigned() && selected->is_array() &&
                 step.get<std::size_t>() < selected->size())
            selected = &(*selected)[step.get<std::size_t>()];
        else
            return false;
    }
    return selected->is_string() && !selected->get_ref<const std::string&>().empty();
}

bool proves_model_output(const PortSinkContext& context, std::string_view raw)
{
    if (raw.empty() || raw == "[DONE]")
        return false;
    const auto payload = nlohmann::json::parse(raw, nullptr, false);
    if (!payload.is_object())
        return false;
    const auto type = payload.value("type", "");
    if (type == "error" || type == "response.error" || type == "response.failed" ||
        type == "response.incomplete" || (payload.contains("error") && !payload.at("error").is_null()))
        return false;
    if (context.request_protocol != nullptr && context.request_protocol->contains("request"))
    {
        const auto& schema = context.request_protocol->at("request");
        if (nonempty_stream_field(payload, schema, "stream_content") ||
            nonempty_stream_field(payload, schema, "stream_reasoning"))
            return true;
    }
    // Some Responses providers send completed output items instead of
    // deltas. Count actual nonempty assistant text or a completed tool
    // invocation (including image-generation tools), not lifecycle
    // metadata such as response.created / response.completed alone.
    const auto has_output = [](const nlohmann::json& item) -> bool
    {
        if (!item.is_object())
            return false;
        const auto kind = item.value("type", "");
        if (kind == "function_call")
            return item.contains("name") && item.at("name").is_string() &&
                   !item.at("name").get_ref<const std::string&>().empty();
        if (kind == "image_generation_call")
            return item.value("status", "") == "completed" && item.contains("result") &&
                   item.at("result").is_string() && !item.at("result").get_ref<const std::string&>().empty();
        if (kind == "message" && item.value("role", "") == "assistant" && item.contains("content") &&
            item.at("content").is_array())
            for (const auto& part : item.at("content"))
                if (part.is_object() && part.value("type", "") == "output_text" && part.contains("text") &&
                    part.at("text").is_string() && !part.at("text").get_ref<const std::string&>().empty())
                    return true;
        return false;
    };
    if (type == "response.output_item.done" && payload.contains("item") && has_output(payload.at("item")))
        return true;
    if (type == "response.completed" && payload.contains("response") && payload.at("response").is_object())
    {
        const auto& response = payload.at("response");
        if (response.value("status", "") == "completed" && response.contains("output") &&
            response.at("output").is_array())
            for (const auto& item : response.at("output"))
                if (has_output(item))
                    return true;
    }
    // Chat Completions uses choices[].delta instead of Responses selectors.
    const auto choices = payload.find("choices");
    if (choices != payload.end() && choices->is_array())
        for (const auto& choice : *choices)
            if (choice.is_object() && choice.contains("delta") && choice.at("delta").is_object())
            {
                const auto& delta = choice.at("delta");
                if (context.tool_parser != nullptr && delta.contains("tool_calls") &&
                    delta.at("tool_calls").is_array())
                    for (const auto& call : delta.at("tool_calls"))
                        if (call.is_object() &&
                            ((call.contains("id") && call.at("id").is_string() &&
                              !call.at("id").get_ref<const std::string&>().empty()) ||
                             (call.contains("function") && call.at("function").is_object() &&
                              ((call.at("function").contains("name") &&
                                call.at("function").at("name").is_string() &&
                                !call.at("function").at("name").get_ref<const std::string&>().empty()) ||
                               (call.at("function").contains("arguments") &&
                                call.at("function").at("arguments").is_string() &&
                                !call.at("function")
                                     .at("arguments")
                                     .get_ref<const std::string&>()
                                     .empty())))))
                            return true;
                for (const char* key : {"content", "reasoning", "reasoning_content"})
                    if (delta.contains(key) && delta.at(key).is_string() &&
                        !delta.at(key).get_ref<const std::string&>().empty())
                        return true;
            }
    return false;
}

void forward_provider_event(PortSinkContext& context, std::string&& raw)
{
    const auto received = nlohmann::json::parse(raw, nullptr, false);
    const ResponseCheckpoint next = collect_response_delta(context, raw);
    if (std::string_view(context.phase) != "summary" && next != ResponseCheckpoint::none &&
        context.response.checkpoint != ResponseCheckpoint::none && next != context.response.checkpoint)
        publish_snapshot(context, context.response.checkpoint);
    if (next != ResponseCheckpoint::none)
        context.response.checkpoint = next;
    nlohmann::json data = {
        {"phase", context.phase}, {"delta_sequence", context.delta_sequence++}, {"raw", std::move(raw)}};
    if (std::string_view(context.phase) == "request" && received.is_object() &&
        received.value("type", "") == "response.completed" && received.contains("response") &&
        received.at("response").is_object())
    {
        const auto& terminal = received.at("response");
        const auto& items = context.response.output_items;
        if (terminal.value("status", "") == "completed" && terminal.contains("output") &&
            terminal.at("output").is_array() && items.is_array() && items != terminal.at("output"))
            data["native_output"] = items;
    }
    if (std::string_view(context.phase) == "request")
        switch (next)
        {
        case ResponseCheckpoint::reasoning:
            data["response"] = "reasoning";
            break;
        case ResponseCheckpoint::content:
            data["response"] = "content";
            break;
        case ResponseCheckpoint::tool:
            data["response"] = "tool";
            break;
        case ResponseCheckpoint::none:
            break;
        }
    const event_port::EventPtr emitted =
        publish_port_event(context, event_port::Level::info, "data", std::move(data));
    if (context.tool_parser != nullptr)
    {
        context.tool_parser->append(emitted->data.at("raw").get_ref<const std::string&>());
        if (context.on_tools != nullptr && *context.on_tools)
            (*context.on_tools)(context.tool_parser->snapshot());
    }
    if (std::string_view(context.phase) == "request" && context.request_protocol != nullptr &&
        context.request_protocol->contains("output_image_rules") && received.is_object())
    {
        auto activity = model_protocol::output_images::project_activity(
            context.request_protocol->at("output_image_rules"), received);
        if (activity.error)
            throw sessions_v2::ErrorException(convert_error<sessions_v2::Error>(std::move(*activity.error)));
        for (auto& transition : *activity.value)
            publish_port_event(context, event_port::Level::info, "image_generation_activity",
                               nlohmann::json{{"phase", "request"},
                                              {"id", transition.at("id")},
                                              {"status", transition.at("status")}});
        auto images = model_protocol::output_images::project(
            context.request_protocol->at("output_image_rules"), received);
        if (images.error)
            throw sessions_v2::ErrorException(convert_error<sessions_v2::Error>(std::move(*images.error)));
        if (!images.value->empty())
            publish_port_event(context, event_port::Level::info, "output_images",
                               nlohmann::json{{"phase", "request"}, {"images", std::move(*images.value)}});
    }
}

sessions_v2::Result<void> receive_provider_event(void* raw_context, std::string&& raw)
{
    try
    {
        auto* context = static_cast<PortSinkContext*>(raw_context);
        if (context->defer_until_request_proof)
        {
            constexpr std::size_t max_buffered_bytes = 16u * 1024u * 1024u;
            if (raw.size() > max_buffered_bytes - context->awaiting_model_bytes)
                throw std::runtime_error("Summary provider sent too much data before model confirmation");
            context->awaiting_model_bytes += raw.size();
            context->awaiting_model_output.push_back(std::move(raw));
            return sessions_v2::Result<void>::success();
        }
        if (std::string_view(context->phase) == "request" && !context->provider_response_observed)
        {
            if (!proves_model_output(*context, raw))
            {
                constexpr std::size_t max_buffered_bytes = 16u * 1024u * 1024u;
                if (raw.size() > max_buffered_bytes - context->awaiting_model_bytes)
                    throw std::runtime_error(
                        "Provider sent too much metadata without a model token or tool call");
                context->awaiting_model_bytes += raw.size();
                context->awaiting_model_output.push_back(std::move(raw));
                return sessions_v2::Result<void>::success();
            }
            context->provider_response_observed = true;
            // One native proof precedes every provider delta/tool event.
            if (context->on_provider_response && *context->on_provider_response)
                (*context->on_provider_response)();
            for (auto& pending : context->awaiting_model_output)
                forward_provider_event(*context, std::move(pending));
            context->awaiting_model_output.clear();
            context->awaiting_model_bytes = 0;
        }
        forward_provider_event(*context, std::move(raw));
        return sessions_v2::Result<void>::success();
    }
    catch (const std::exception& exception)
    {
        return sessions_v2::Result<void>::failure(
            convert_error<sessions_v2::Error>(exception_error("receive_provider_event", exception)));
    }
    catch (...)
    {
        return sessions_v2::Result<void>::failure(
            sessions_v2::Error{"sessions_v2", "receive_provider_event", "unknown_exception", "", {}, {}});
    }
}

sessions_v2::Result<void> finish_provider_stream(void* raw_context)
{
    try
    {
        auto* context = static_cast<PortSinkContext*>(raw_context);
        if (std::string_view(context->phase) == "summary" && context->summary_started)
        {
            context->summary_duration_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                                               std::chrono::steady_clock::now() - *context->summary_started)
                                               .count();
            // A Session-owned display lifecycle is observable while the
            // summary provider transcript stays gated on model proof.
            checked_port(*context->port, event_port::Emit{"sessions_v2", event_port::Level::info, "summary_finished",
                                          stream_references(*context->stream_id, context->loop_id),
                                          summary_finish_data(*context)});
        }
        if (context->defer_until_request_proof)
        {
            if (context->finished != nullptr)
                *context->finished = true;
            return sessions_v2::Result<void>::success();
        }

        // HTTP 200/stream EOF without output is NOT proof of model work.
        // Keep non-output metadata private; no finished provider event.
        if (std::string_view(context->phase) == "request" && !context->provider_response_observed)
            return sessions_v2::Result<void>::success();

        flush_response_snapshot(*context);

        nlohmann::json finished_data = std::string_view(context->phase) == "summary"
                                           ? summary_finish_data(*context)
                                           : nlohmann::json{{"phase", context->phase}};
        publish_port_event(*context, event_port::Level::info, "finished", std::move(finished_data));

        if (context->finished != nullptr)
        {
            *context->finished = true;
        }
        return sessions_v2::Result<void>::success();
    }
    catch (const std::exception& exception)
    {
        return sessions_v2::Result<void>::failure(
            convert_error<sessions_v2::Error>(exception_error("finish_provider_stream", exception)));
    }
    catch (...)
    {
        return sessions_v2::Result<void>::failure(
            sessions_v2::Error{"sessions_v2", "finish_provider_stream", "unknown_exception", "", {}, {}});
    }
}

sessions_v2::EventSink provider_sink(PortSinkContext* context, std::stop_token stop) noexcept
{
    return sessions_v2::EventSink{context, &receive_provider_event, &finish_provider_stream, stop};
}

} // namespace

CompactionResult compact_turn_history(EventPortCapabilities port, const std::string& credential_signature, const std::string& endpoint,
                                      const std::string& model_id,
                                      sessions_v2::TransportProvider selected_provider,
                                      std::string_view compaction_prompt, const nlohmann::json& history,
                                      std::stop_token stop, const nlohmann::json& request_options,
                                      const nlohmann::json& request_protocol, std::string_view loop_id)
{
    const std::string stream_id =
        next_request_stream_id();
    bool summary_finished = false;
    PortSinkContext summary_context{};
    summary_context.port = &port;
    summary_context.stream_id = &stream_id;
    summary_context.phase = "summary";
    summary_context.finished = &summary_finished;
    summary_context.request_protocol = &request_protocol;
    summary_context.loop_id = loop_id;
    begin_summary_timing(summary_context);
    publish_port_event(summary_context, event_port::Level::info, "started",
                       summary_start_data(summary_context));
    return sessions_v2::compact_history(credential_signature, selected_provider, endpoint, model_id,
                                        compaction_prompt, history, provider_sink(&summary_context, stop),
                                        request_options, request_protocol, loop_id);
}

TurnResult run_turn(EventPortCapabilities port, const std::string& credential_signature, const std::string& endpoint,
                    const std::string& model_id, sessions_v2::TransportProvider selected_provider,
                    std::string_view compaction_prompt, std::string_view context_prompt,
                    const nlohmann::json& session_current, const nlohmann::json& tool_definitions,
                    bool compact, const nlohmann::json& history,
                    const std::function<void(const nlohmann::json&)>& on_tools,
                    const std::function<void(const nlohmann::json&)>& on_messages, std::stop_token stop,
                    const nlohmann::json& request_options, const nlohmann::json& request_protocol,
                    const std::filesystem::path& workspace_path, bool image_enabled,
                    const std::function<void()>& on_provider_response, std::string_view loop_id,
                    bool transcript, RequestDispatch* dispatch, RequestRunner request_runner)
{
    if (stop.stop_requested())
        throw ErrorException(
            Error{"sessions_v2", "request", "cancelled", "Session cancellation was requested", {}, {}});
    const bool has_summary = compact && !history.empty();
    ToolStreamParser tool_parser = request_protocol.contains("tool_use_rules")
        ? ToolStreamParser(request_protocol.at("tool_use_rules").at("stream"), std::in_place)
        : ToolStreamParser(endpoint);

    const std::string stream_id =
        next_request_stream_id();

    bool summary_finished = !has_summary;
    PortSinkContext request_context{};
    request_context.port = &port;
    request_context.stream_id = &stream_id;
    request_context.phase = "request";
    request_context.tool_parser = &tool_parser;
    PortSinkContext summary_context{};
    summary_context.port = &port;
    summary_context.stream_id = &stream_id;
    summary_context.phase = "summary";
    summary_context.finished = &summary_finished;
    request_context.loop_id = loop_id;
    summary_context.loop_id = loop_id;
    request_context.request_protocol = &request_protocol;
    summary_context.request_protocol = &request_protocol;
    request_context.on_tools = &on_tools;
    summary_context.defer_until_request_proof = has_summary;
    // A compaction summary is not confirmation of the actual user Request.
    // Keep its provider events in RAM until the first token/tool of the
    // subsequent response Request. Native proof must precede both streams.
    const std::function<void()> confirm_and_flush = [&]
    {
        if (on_provider_response)
            on_provider_response();
        if (!has_summary)
            return;
        publish_port_event(summary_context, event_port::Level::info, "started",
                           summary_start_data(summary_context));
        for (auto& raw : summary_context.awaiting_model_output)
            forward_provider_event(summary_context, std::move(raw));
        summary_context.awaiting_model_output.clear();
        summary_context.awaiting_model_bytes = 0;
        summary_context.defer_until_request_proof = false;
        flush_response_snapshot(summary_context);
        publish_port_event(summary_context, event_port::Level::info, "finished",
                           summary_finish_data(summary_context));
        // The active Request's native output and tool results were emitted
        // before compaction. Replay their exact, ordered Session-owned
        // messages only AFTER summary_finished, with an explicit durable
        // boundary marker. Consumers must not infer this suffix from past
        // tool events or accidentally include it in the summary itself.
        checked_port(port, event_port::Emit{"sessions_v2", event_port::Level::info, "compaction_session_current",
                                      stream_references(stream_id, loop_id),
                                      nlohmann::json{{"version", 1},
                                                     {"phase", "compaction"},
                                                     {"special", true},
                                                     {"loop_id", std::string(loop_id)},
                                                     {"messages", session_current.at("messages")}}});
    };
    request_context.on_provider_response = &confirm_and_flush;

    // Tests can inject a deterministic provider event source without linking
    // a duplicate global Request symbol; production always chooses its exact
    // canonical Request Public operation when no alternate is supplied.
    const auto execute_request = request_runner ? request_runner : &sessions_v2::request;
    CompactionResult request_result = [&]
    {
        try
        {
            if (stop.stop_requested())
                throw ErrorException(Error{
                    "sessions_v2", "request", "cancelled", "Session cancellation was requested", {}, {}});
            if (has_summary)
            {
                begin_summary_timing(summary_context);
                // Actual summary start, not the subsequent Request's first
                // token. This does not confirm a user Request or expose
                // any provider output held by defer_until_request_proof.
                checked_port(port, event_port::Emit{"sessions_v2", event_port::Level::info, "summary_started",
                                              stream_references(stream_id, loop_id),
                                              summary_start_data(summary_context)});
            }
            return execute_request(credential_signature, selected_provider, endpoint, model_id,
                                        compaction_prompt, context_prompt, session_current, tool_definitions,
                                        compact, history, provider_sink(&request_context, stop),
                                        has_summary ? provider_sink(&summary_context, stop)
                                                    : sessions_v2::EventSink{},
                                        nullptr, on_messages, request_options, request_protocol,
                                        workspace_path, image_enabled, loop_id, transcript, dispatch);
        }
        catch (const ErrorException&)
        {
            // The Session boundary publishes this structured failure once.
            if (has_summary && !summary_finished && summary_context.summary_started)
                checked_port(port, event_port::Emit{"sessions_v2", event_port::Level::warning, "summary_failed",
                                              stream_references(stream_id, loop_id),
                                              summary_finish_data(summary_context)});
            throw;
        }
        catch (const std::exception& error)
        {
            if (has_summary && !summary_finished && summary_context.summary_started)
                checked_port(port, event_port::Emit{"sessions_v2", event_port::Level::warning, "summary_failed",
                                              stream_references(stream_id, loop_id),
                                              summary_finish_data(summary_context)});
            PortSinkContext& context = summary_finished ? request_context : summary_context;

            if (!context.defer_until_request_proof &&
                (std::string_view(context.phase) == "summary" || context.provider_response_observed))
            {
                flush_response_snapshot(context);
                publish_port_event(
                    context, event_port::Level::error, "failed",
                    nlohmann::json{{"phase", context.phase}, {"error", exception_error("request", error)}});
            }
            throw;
        }
        catch (...)
        {
            if (has_summary && !summary_finished && summary_context.summary_started)
                checked_port(port, event_port::Emit{"sessions_v2", event_port::Level::warning, "summary_failed",
                                              stream_references(stream_id, loop_id),
                                              summary_finish_data(summary_context)});
            PortSinkContext& context = summary_finished ? request_context : summary_context;

            if (!context.defer_until_request_proof &&
                (std::string_view(context.phase) == "summary" || context.provider_response_observed))
            {
                flush_response_snapshot(context);
                publish_port_event(
                    context, event_port::Level::error, "failed",
                    nlohmann::json{{"phase", context.phase},
                                   {"error", exception_error("request", std::current_exception())}});
            }
            throw;
        }
    }();

    if (on_tools)
        on_tools(tool_parser.snapshot(true));
    return TurnResult{{std::move(request_result.messages), std::move(request_result.usage)}, tool_parser.finish(),
                      std::move(request_context.response.output_items),
                      std::move(request_context.response.content)};
}
} // namespace sessions_v2::detail

// Session admission and Request execution share one native lifecycle owner.
namespace sessions_v2
{
namespace
{
void fail(detail::SessionData& data)
{
    detail::fail_session(data, std::current_exception());
    if (data.failure)
        detail::emit_session_failure(data.port, *data.failure);
}
detail::TurnResult execute_request_turn(
    const detail::TurnInput& input,
    const std::function<void(const nlohmann::json&)>& on_tools,
    const std::function<void(const nlohmann::json&)>& on_messages,
    std::stop_token stop,
    const std::function<void()>& on_provider_response)
{
    return detail::run_turn(
        input.event_port, input.credential_signature, input.endpoint, input.model_id, input.selected_provider,
        input.compaction_prompt, input.context_prompt, input.session_current, input.tool_definitions,
        input.compact, input.history, on_tools, on_messages, stop, input.request_options,
        input.request_protocol, input.workspace_path, input.image_enabled, on_provider_response,
        input.loop_id, input.transcript, input.dispatch, input.request_runner);
}
} // namespace

RequestStage declare_request(Session& session)
{
    detail::SessionData& data = *session.data_;
    detail::require_state(data, SessionState::request);

    try
    {
        detail::require_not_cancelled(data, "declare_request");
        const std::uint64_t current_estimate =
            data.unconfirmed_context_estimate ? *data.unconfirmed_context_estimate
                                              : model_protocol::context_usage::estimate(data.session_current);
        const std::uint64_t total_usage = detail::checked_add(data.usage_checkpoint, current_estimate);
        const bool compact = detail::should_compact(total_usage, data.compact_threshold);
        const std::uint64_t token = detail::declare_stage(data);

        return RequestStage(data.generation, token, compact, total_usage, data.context_limit, data.model_id,
                            data.selected_provider);
    }
    catch (...)
    {
        detail::fail_session(data, std::current_exception());
        if (data.failure.has_value())
            detail::emit_session_failure(data.port, *data.failure);
        throw;
    }
}

std::uint64_t start_request(Session& session, RequestStage&& stage)
{
    if (!session.data_)
        throw std::logic_error("session is closed");
    auto& data = *session.data_;
    detail::require_stage(data, SessionState::request, stage.generation_, stage.token_);
    try
    {
        detail::require_not_cancelled(data, "start_request");
        const auto id = stage.token_;
        data.terminal_unsandboxed_grants.clear();
        detail::emit_request_payload(id, data.loop_id, data.session_current.at("messages"),
                                     !data.request_payload_started,
                                     data.port.emit_operation);
        // Advance even when diagnostic delivery failed: never resend old
        // bodies or let an observer failure change native progression.
        data.retry_current = data.session_current;
        data.retry_applied_messages = data.applied_user_messages;
        data.retry_tool_context_started = data.tool_context_started;
        data.retry_payload_started = data.request_payload_started;
        data.request_payload_started = true;
        data.streaming_turn = std::make_unique<detail::StreamingTurn>(
            data.port,
            detail::TurnInput{data.credential_signature,
                              data.endpoint,
                              data.model_id,
                              data.request_options,
                              data.request_protocol,
                              data.selected_provider,
                              data.compaction_prompt,
                              data.context_prompt,
                              data.session_current,
                              data.tool_definitions,
                              data.history,
                              stage.compact_,
                              data.workspace_path,
                              data.image_enabled,
                              detail::mcp_event_origins(data.mcp_tools),
                              data.execution_tool_definitions,
                              data.applied_user_messages,
                              data.loop_id,
                              data.transcript,
                              &data.request_dispatch,
                              data.retry_origin_turn_id,
                              data.retry_attempt,
                              data.retry_maximum,
                              data.port,
                              &execute_request_turn,
                              data.request_runner},
            id, stage.context_usage_, data.context_limit, data.close_token,
            detail::checked_add, detail::exact_context_usage,
            model_protocol::context_usage::estimate);
        data.applied_user_messages.clear();
        detail::reset_current_messages(data.session_current);
        data.tool_context_started = false;
        detail::commit_stage(data, SessionState::streaming);
        return id;
    }
    catch (...)
    {
        fail(data);
        throw;
    }
}

std::uint64_t retry_request(Session& session, std::uint64_t failed_turn_id, std::uint64_t origin_turn_id,
                            std::uint32_t attempt, std::uint32_t maximum)
{
    if (!session.data_)
        throw std::logic_error("session is closed");
    auto& data = *session.data_;
    detail::require_not_cancelled(data, "retry_request");
    detail::require_state(data, SessionState::streaming);
    if (!data.streaming_turn || data.streaming_turn->id() != failed_turn_id ||
        !data.streaming_turn->retryable_failure() || attempt == 0 || maximum == 0 || attempt > maximum ||
        attempt > 100 || maximum > 100 || origin_turn_id == 0 ||
        (attempt == 1 && origin_turn_id != failed_turn_id) ||
        (attempt > 1 && origin_turn_id != data.retry_origin_turn_id) ||
        (data.retry_attempt != 0 && attempt != data.retry_attempt + 1) ||
        (data.retry_attempt != 0 && maximum != data.retry_maximum))
        throw ErrorException(Error{"sessions_v2",
                                   "retry_request",
                                   "state_error",
                                   "Only a failed, unconfirmed Request can be retried in order",
                                   {},
                                   {}});

    // Restore the exact pre-Request input. Neither persisted history nor
    // provider-assigned turn IDs are rewritten or duplicated.
    data.streaming_turn.reset();
    data.session_current = data.retry_current;
    data.applied_user_messages = data.retry_applied_messages;
    data.tool_context_started = data.retry_tool_context_started;
    data.request_payload_started = data.retry_payload_started;
    data.retry_attempt = attempt;
    data.retry_maximum = maximum;
    data.retry_origin_turn_id = origin_turn_id;
    detail::commit_stage(data, SessionState::request);
    auto stage = declare_request(session);
    const auto next_turn_id = data.active_stage_token;
    // Synchronous event must precede next Request payload and model start.
    detail::checked_port(data.port, event_port::Emit{"sessions_v2",
                                          event_port::Level::warning,
                                          "request_retry_started",
                                          {},
                                          {{"previous_turn_id", failed_turn_id},
                                           {"origin_turn_id", origin_turn_id},
                                           {"turn_id", next_turn_id},
                                           {"attempt", attempt},
                                           {"maximum", maximum},
                                           {"loop_id", data.loop_id}}});
    return start_request(session, std::move(stage));
}
} // namespace sessions_v2
