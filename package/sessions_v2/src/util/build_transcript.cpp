#include "build_transcript.h"
#include <error/error.shared_leaf.h>
#include <optional>
#include <string_view>

namespace sessions_v2::detail
{
    namespace
    {
        using json = nlohmann::json;

        // Tool Runtime already supplies provider-ready input_image parts beside
        // image_asset metadata. Keep those images out of the text transcript and
        // attach them as real content parts to the compaction request instead.
        // Wire representation is selected later by the model_protocol history DSL.
        std::optional<std::string> image_url(const json& value)
        {
            if (value.is_string()) return value.get<std::string>();
            if (value.is_object() && value.contains("url") && value["url"].is_string())
                return value["url"].get<std::string>();
            return std::nullopt;
        }

        struct Images
        {
            json parts = json::array();
            std::size_t unresolved_metadata = 0;
        };

        // nullopt means image-only content (it must not be serialized as text).
        std::optional<json> without_images(const json& value, Images& images)
        {
            if (value.is_string())
            {
                const auto& text = value.get_ref<const std::string&>();
                if (text.starts_with("data:image/"))
                {
                    images.parts.push_back({{"type", "input_image"}, {"image_url", text}});
                    return std::nullopt;
                }
                // Legacy tool results sometimes wrap content parts in a JSON
                // string. Parse only structured strings; preserve normal prose.
                const auto first = text.find_first_not_of(" \t\r\n");
                if (first != std::string::npos
                    && (text[first] == '{' || text[first] == '['))
                {
                    const auto parsed = json::parse(text, nullptr, false);
                    if (!parsed.is_discarded())
                    {
                        const auto previous_count = images.parts.size();
                        const auto previous_metadata = images.unresolved_metadata;
                        const auto cleaned = without_images(parsed, images);
                        if (images.parts.size() != previous_count
                            || images.unresolved_metadata != previous_metadata)
                        {
                            if (cleaned) return json(cleaned->dump());
                            return std::nullopt;
                        }
                    }
                }
                return value;
            }
            if (value.is_array())
            {
                json clean = json::array();
                for (const auto& item : value)
                    if (auto kept = without_images(item, images))
                        clean.push_back(std::move(*kept));
                if (clean.empty()) return std::nullopt;
                return clean;
            }
            if (!value.is_object()) return value;

            const auto type = value.value("type", json());
            const auto kind = value.value("kind", json());
            if (type == "input_image" || type == "image_url")
            {
                const auto it = value.find("image_url");
                const auto url = it == value.end() ? std::nullopt : image_url(*it);
                if (!url || url->empty())
                    throw std::invalid_argument("Compaction image part has no image URL");
                images.parts.push_back({{"type", "input_image"}, {"image_url", *url}});
                return std::nullopt;
            }
            if (type == "image_asset" || kind == "image_asset")
            {
                const auto payload = value.find("data_base64");
                const auto mime = value.find("mime_type");
                if (payload != value.end() && payload->is_string()
                    && !payload->get_ref<const std::string&>().empty()
                    && mime != value.end() && mime->is_string()
                    && mime->get_ref<const std::string&>().starts_with("image/"))
                {
                    images.parts.push_back({{"type", "input_image"},
                        {"image_url", "data:" + mime->get<std::string>() + ";base64,"
                            + payload->get<std::string>()}});
                }
                else
                    ++images.unresolved_metadata;
                return std::nullopt;
            }
            json clean = json::object();
            for (const auto& entry : value.items())
                if (auto kept = without_images(entry.value(), images))
                    clean[entry.key()] = std::move(*kept);
            if ((type == "input_text" || type == "text") && !clean.contains("text"))
                return std::nullopt;
            if (clean.empty()) return std::nullopt;
            return clean;
        }
    }

    sessions_v2::Result<nlohmann::json> build_transcript(const nlohmann::json& message)
    {
        try
        {
            std::string transcript;
            Images images;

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

            const auto append_message = [&](const nlohmann::json& source)
            {
                nlohmann::json item = source;
                if (source.contains("content"))
                {
                    const auto before = images.parts.size();
                    const auto unresolved = images.unresolved_metadata;
                    item["content"] = without_images(source.at("content"), images).value_or(nullptr);
                    if (images.unresolved_metadata - unresolved > images.parts.size() - before)
                        throw std::invalid_argument(
                            "Compaction image asset is missing materialized image bytes");
                }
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

            if (images.parts.empty())
                return sessions_v2::Result<nlohmann::json>::success(nlohmann::json{
                    {"role", "user"}, {"content", std::move(transcript)}});

            // The transcript remains text-only. Image content stays as distinct
            // multimodal parts so a vision model can inspect it during compaction.
            nlohmann::json parts = nlohmann::json::array({
                {{"type", "input_text"}, {"text", std::move(transcript)}}});
            for (auto& image : images.parts)
                parts.push_back(std::move(image));
            return sessions_v2::Result<nlohmann::json>::success(nlohmann::json{
                {"role", "user"}, {"content", std::move(parts)}});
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
