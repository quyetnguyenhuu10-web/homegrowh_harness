#include "tool_stream_parser.h"
#include <error/error.h>

#include <cstdint>
#include <limits>
#include <utility>

namespace sessions::detail
{
    namespace
    {
        [[noreturn]] void parser_error(
            std::string type,
            std::string message,
            nlohmann::json data = nlohmann::json::object())
        {
            std::vector<Error> causes;
            std::vector<nlohmann::json> details;
            if (!data.empty()) details.push_back(std::move(data));
            throw ErrorException(Error{
                "sessions",
                "parse_tool_stream",
                std::move(type),
                std::move(message),
                std::move(details),
                std::move(causes)
            });
        }

        void merge_set_once(
            nlohmann::json& target,
            const char* field,
            const nlohmann::json& value,
            std::size_t tool_index,
            const nlohmann::json& raw)
        {
            if (value.is_null()) return;
            auto current = target.find(field);
            if (current == target.end() || current->is_null())
            {
                target[field] = value;
                return;
            }
            if (*current == value) return;
            parser_error(
                "protocol_error",
                "Tool fragment changed a set-once field",
                {{"tool_index", tool_index}, {"field", field},
                    {"previous", *current}, {"fragment", value}, {"raw", raw}});
        }

        void merge_append(
            nlohmann::json& target,
            const char* field,
            const nlohmann::json& value,
            std::size_t tool_index,
            const nlohmann::json& raw)
        {
            if (value.is_null()) return;
            auto current = target.find(field);
            if (current == target.end() || current->is_null())
            {
                target[field] = value;
                return;
            }
            if (current->is_string() && value.is_string())
            {
                current->get_ref<std::string&>() += value.get_ref<const std::string&>();
                return;
            }
            parser_error(
                "protocol_error",
                "Tool fragment cannot be appended to the current field",
                {{"tool_index", tool_index}, {"field", field},
                    {"previous", *current}, {"fragment", value}, {"raw", raw}});
        }

        bool canonicalize(const nlohmann::json& call, nlohmann::json& canonical)
        {
            if (!call.is_object()) return false;

            const auto id = call.find("id");
            const auto type = call.find("type");
            const auto function = call.find("function");
            if (id == call.end() || !id->is_string() || id->get_ref<const std::string&>().empty()
                || type == call.end() || !type->is_string() || *type != "function"
                || function == call.end() || !function->is_object())
                return false;

            const auto name = function->find("name");
            const auto arguments = function->find("arguments");
            if (name == function->end() || !name->is_string()
                || name->get_ref<const std::string&>().empty()
                || arguments == function->end() || !arguments->is_string())
                return false;

            const nlohmann::json parsed_arguments = nlohmann::json::parse(
                arguments->get_ref<const std::string&>(), nullptr, false);
            if (!parsed_arguments.is_object() && !parsed_arguments.is_array())
                return false;

            canonical = call;
            canonical["function"]["arguments"] = parsed_arguments;
            return true;
        }
    }

    void ToolStreamParser::append_tool_call(const nlohmann::json& call)
    {
        if (!call.is_object())
        {
            malformed_calls_.push_back(call);
            return;
        }

        const auto index = call.find("index");
        if (index == call.end() || !index->is_number_integer()
            || (!index->is_number_unsigned() && index->get<std::int64_t>() < 0))
        {
            malformed_calls_.push_back(call);
            return;
        }

        const auto tool_index64 = index->get<std::uint64_t>();
        if (tool_index64 > (std::numeric_limits<std::size_t>::max)())
            parser_error("protocol_error", "Tool index overflow", {{"tool_index", tool_index64}});
        const auto tool_index = static_cast<std::size_t>(tool_index64);

        auto& entry = tool_calls_[tool_index];
        if (!entry.frozen) entry.raw.push_back(call);

        const auto id = call.find("id");
        if (id != call.end()) merge_set_once(entry.call, "id", *id, tool_index, call);

        const auto type = call.find("type");
        if (type != call.end()) merge_set_once(entry.call, "type", *type, tool_index, call);

        const auto function = call.find("function");
        if (function == call.end() || function->is_null()) return;
        if (!function->is_object())
        {
            entry.call["function"] = *function;
            return;
        }

        auto& target_function = entry.call["function"];
        if (target_function.is_null()) target_function = nlohmann::json::object();
        if (!target_function.is_object())
            parser_error(
                "protocol_error",
                "Tool function fragment conflicts with the current function value",
                {{"tool_index", tool_index}, {"previous", target_function}, {"raw", call}});

        const auto name = function->find("name");
        if (name != function->end())
            merge_append(target_function, "name", *name, tool_index, call);

        const auto arguments = function->find("arguments");
        if (arguments != function->end())
            merge_append(target_function, "arguments", *arguments, tool_index, call);
    }

    void ToolStreamParser::append(std::string_view event)
    {
        if (consumed_)
            parser_error("state_error", "Tool stream has already been consumed");
        if (eof_)
            parser_error("state_error", "Tool stream has already reached EOF");
        if (event.empty() || event == "[DONE]") return;

        try
        {
            const nlohmann::json payload = nlohmann::json::parse(event);
            if (!payload.is_object())
                parser_error("protocol_error", "Provider tool event must be an object", {{"event", payload}});

            const auto choices = payload.find("choices");
            if (choices == payload.end() || !choices->is_array()) return;

            for (const auto& choice : *choices)
            {
                if (!choice.is_object()) continue;
                const auto delta = choice.find("delta");
                if (delta == choice.end() || !delta->is_object()) continue;
                const auto calls = delta->find("tool_calls");
                if (calls == delta->end() || calls->is_null()) continue;
                if (!calls->is_array())
                {
                    malformed_calls_.push_back(*calls);
                    continue;
                }
                for (const auto& call : *calls) append_tool_call(call);
            }

            (void)collect(false);
        }
        catch (const ErrorException&)
        {
            throw;
        }
        catch (const std::exception& error)
        {
            throw ErrorException(exception_error("parse_tool_stream", error));
        }
        catch (...)
        {
            throw ErrorException(exception_error("parse_tool_stream", std::current_exception()));
        }
    }

    nlohmann::json ToolStreamParser::collect(bool final)
    {
        if (consumed_)
            parser_error("state_error", "Tool stream has already been consumed");

        if (final && !eof_)
        {
            std::size_t next = tool_calls_.empty() ? 0 : tool_calls_.rbegin()->first + 1;
            if (!tool_calls_.empty() && tool_calls_.rbegin()->first == (std::numeric_limits<std::size_t>::max)()
                && !malformed_calls_.empty())
                parser_error("protocol_error", "Tool index overflow");

            for (auto& raw : malformed_calls_)
            {
                auto& entry = tool_calls_[next];
                entry.call = std::move(raw);
                if (next != (std::numeric_limits<std::size_t>::max)()) ++next;
            }
            malformed_calls_.clear();
            eof_ = true;
        }

        auto result = nlohmann::json::array();
        for (auto& [index, entry] : tool_calls_)
        {
            nlohmann::json canonical;
            const bool complete = canonicalize(entry.call, canonical);

            if (entry.frozen && (!complete || *entry.frozen != canonical))
            {
                parser_error(
                    "protocol_error",
                    "Tool call changed after becoming ready",
                    {{"tool_index", index}, {"previous", *entry.frozen}, {"tool_call", entry.call}});
            }
            if (!entry.frozen && complete)
            {
                entry.frozen = std::move(canonical);
                entry.raw.clear();
            }
            if (eof_ && !complete && !entry.raw.empty() && entry.call.is_object())
                entry.call["provider_fragments"] = std::move(entry.raw);

            result.push_back({
                {"tool_index", index},
                {"tool_call", entry.call},
                {"ready", complete || eof_}
            });
        }
        return result;
    }

    nlohmann::json ToolStreamParser::snapshot(bool final)
    {
        return collect(final);
    }

    nlohmann::json ToolStreamParser::finish()
    {
        (void)collect(true);
        nlohmann::json result = nlohmann::json::array();
        for (auto& [index, entry] : tool_calls_)
        {
            (void)index;
            result.push_back(std::move(entry.call));
        }
        tool_calls_.clear();
        consumed_ = true;
        return result;
    }
}
