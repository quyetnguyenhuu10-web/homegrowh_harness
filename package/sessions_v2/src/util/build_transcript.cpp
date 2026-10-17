#include "build_transcript.h"
#include <error/error.shared_leaf.h>

namespace sessions_v2::detail
{
    namespace
    {
        bool has_image_asset(const nlohmann::json& value)
        {
            if (value.is_array())
            {
                for (const auto& item : value)
                    if (has_image_asset(item)) return true;
                return false;
            }
            if (!value.is_object()) return false;
            if ((value.contains("kind") && value.at("kind") == "image_asset")
                || (value.contains("type") && (value.at("type") == "image_asset"
                    || value.at("type") == "input_image")))
                return true;
            for (const auto& member : value.items())
                if (has_image_asset(member.value())) return true;
            return false;
        }

        bool contains_image_history(const nlohmann::json& history)
        {
            if (!history.is_array()) return false;
            for (const auto& item : history)
            {
                if (!item.is_object() || !item.contains("content")) continue;
                const auto& content = item.at("content");
                if (has_image_asset(content)) return true;
                if (item.value("role", "") != "tool" || !content.is_string()) continue;
                const auto parsed = nlohmann::json::parse(
                    content.get_ref<const std::string&>(), nullptr, false);
                if (!parsed.is_discarded() && has_image_asset(parsed)) return true;
            }
            return false;
        }
    }

    sessions_v2::Result<nlohmann::json> build_transcript(const nlohmann::json& message)
    {
        try
        {
            if (contains_image_history(message))
                return sessions_v2::Result<nlohmann::json>::failure(Error{
                    "sessions_v2", "build_transcript", "unsupported_model",
                    "Text-only compaction cannot summarize unmaterialized image assets",
                    {}, {}});
            std::string transcript;

            const auto append_content = [&](const nlohmann::json& content)
            {
                if (content.is_null())
                {
                    return;
                }

                if (content.is_string())
                {
                    transcript += content.get<std::string>();
                    return;
                }

                transcript += content.dump();
            };

            const auto append_message = [&](const nlohmann::json& item)
            {
                const std::string role = item.at("role").get<std::string>();

                if (role == "assistant")
                {
                    transcript += "<assistant>\n";

                    const auto reasoning = item.find("reasoning_content");

                    if (
                        reasoning != item.end() &&
                        !reasoning->is_null() &&
                        (!reasoning->is_string() || !reasoning->get_ref<const std::string&>().empty()))
                    {
                        transcript += "<thinking>\n";
                        append_content(*reasoning);
                        transcript += "\n</thinking>\n";
                    }

                    const auto content = item.find("content");

                    if (content != item.end() && !content->is_null())
                    {
                        append_content(*content);
                        transcript += '\n';
                    }

                    const auto tool_calls = item.find("tool_calls");

                    if (
                        tool_calls != item.end() &&
                        tool_calls->is_array() &&
                        !tool_calls->empty())
                    {
                        transcript += "<tool_call>\n";
                        transcript += tool_calls->dump();
                        transcript += "\n</tool_call>\n";
                    }

                    transcript += "</assistant>\n";
                    return;
                }

                if (role == "user")
                {
                    transcript += "<user>\n";

                    const auto content = item.find("content");

                    if (content != item.end() && !content->is_null())
                    {
                        append_content(*content);
                        transcript += '\n';
                    }

                    transcript += "</user>\n";
                    return;
                }

                if (role == "tool")
                {
                    transcript += "<user>\n<tool_results>\n";
                    transcript += item.dump();
                    transcript += "\n</tool_results>\n</user>\n";
                }
            };

            if (message.is_array())
            {
                for (const nlohmann::json& item : message)
                {
                    append_message(item);
                }
            }
            else
            {
                append_message(message);
            }

            return sessions_v2::Result<nlohmann::json>::success(nlohmann::json{
                {"role", "user"},
                {"content", std::move(transcript)}
            });
        }
        catch (...)
        {
            auto error = convert_error<sessions_v2::Error>(
                exception_error("build_transcript", std::current_exception()));
            error.data.push_back({{"messages", message}});
            return sessions_v2::Result<nlohmann::json>::failure(std::move(error));
        }
    }
}
