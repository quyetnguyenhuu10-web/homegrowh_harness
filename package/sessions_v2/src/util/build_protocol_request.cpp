#include "build_protocol_request.h"

#include <model_protocol>
#include <error/error.shared_leaf.h>

#include <map>
#include <string>
#include <fstream>
#include <iterator>
#include <algorithm>

namespace sessions_v2::detail
{
    namespace
    {
        std::string image_base64(std::string_view bytes)
        {
            constexpr char table[] =
                "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            std::string encoded;
            encoded.reserve(((bytes.size() + 2) / 3) * 4);
            for (std::size_t at = 0; at < bytes.size(); at += 3)
            {
                const auto a = static_cast<unsigned char>(bytes[at]);
                const auto b = at + 1 < bytes.size()
                    ? static_cast<unsigned char>(bytes[at + 1]) : 0;
                const auto c = at + 2 < bytes.size()
                    ? static_cast<unsigned char>(bytes[at + 2]) : 0;
                encoded.push_back(table[a >> 2]);
                encoded.push_back(table[((a & 3) << 4) | (b >> 4)]);
                encoded.push_back(at + 1 < bytes.size()
                    ? table[((b & 15) << 2) | (c >> 6)] : '=');
                encoded.push_back(at + 2 < bytes.size() ? table[c & 63] : '=');
            }
            return encoded;
        }

        void materialize_asset_images(nlohmann::json& messages,
            const nlohmann::json& protocol, bool image_enabled)
        {
            if (!messages.is_array()) return;
            for (auto& message : messages)
            {
                if (!message.is_object() || message.value("role", "") != "user"
                    || !message.contains("content") || !message["content"].is_array())
                    continue;
                for (auto& part : message["content"])
                {
                    if (!part.is_object() || part.value("type", "") != "input_image"
                        || !part.contains("image_url") || !part["image_url"].is_string())
                        continue;
                    const auto url = part["image_url"].get<std::string>();
                    if (!url.starts_with("hhasset:")) continue;
                    if (!image_enabled)
                    {
                        part = {{"type", "input_text"},
                            {"text", "[Ảnh đính kèm không khả dụng với mô hình chỉ hỗ trợ văn bản]"}};
                        continue;
                    }
                    const std::string filename = url.substr(8);
                    const auto dot = filename.rfind('.');
                    if (dot != 64 || filename.size() < 68
                        || !std::all_of(filename.begin(), filename.begin() + 64,
                            [](char c) { return (c >= 'a' && c <= 'f') || (c >= '0' && c <= '9'); }))
                        throw std::invalid_argument("Malformed image attachment ID");
                    const std::string suffix = filename.substr(dot + 1);
                    const std::string mime = suffix == "png" ? "image/png"
                        : suffix == "jpg" ? "image/jpeg"
                        : suffix == "webp" ? "image/webp"
                        : suffix == "gif" ? "image/gif" : "";
                    if (mime.empty()) throw std::invalid_argument("Unsupported image attachment MIME");
                    if (!protocol.contains("asset_root") || !protocol["asset_root"].is_string()
                        || protocol["asset_root"].get<std::string>().empty())
                        throw std::invalid_argument("Image attachment has no trusted Host asset root");
                    const std::filesystem::path file =
                        std::filesystem::path(protocol["asset_root"].get<std::string>()) / "assets" / filename;
                    std::error_code ec;
                    const auto size = std::filesystem::file_size(file, ec);
                    if (ec || size == 0 || size > 20u * 1024u * 1024u
                        || !std::filesystem::is_regular_file(file))
                        throw std::invalid_argument("Image attachment missing or over size limit");
                    std::ifstream input(file, std::ios::binary);
                    if (!input) throw std::invalid_argument("Cannot read image attachment");
                    const std::string bytes(std::istreambuf_iterator<char>{input}, {});
                    if (bytes.size() != size)
                        throw std::invalid_argument("Incomplete image attachment read");
                    // The declared MIME must match the original content, not
                    // the untrusted extension alone.
                    const auto has = [&](std::initializer_list<unsigned char> prefix) {
                        if (bytes.size() < prefix.size()) return false;
                        return std::equal(prefix.begin(), prefix.end(), bytes.begin(),
                            [](unsigned char a, char b) { return a == static_cast<unsigned char>(b); });
                    };
                    const bool valid = suffix == "png" ? has({0x89, 'P','N','G',13,10,26,10})
                        : suffix == "jpg" ? has({0xff,0xd8,0xff})
                        : suffix == "gif" ? (bytes.starts_with("GIF87a") || bytes.starts_with("GIF89a"))
                        : bytes.size() >= 12 && bytes.starts_with("RIFF")
                            && bytes.substr(8, 4) == "WEBP";
                    if (!valid) throw std::invalid_argument("Image attachment MIME mismatch");
                    part["image_url"] = "data:" + mime + ";base64," + image_base64(bytes);
                }
            }
        }
    }
    void require_complete_tool_results(const nlohmann::json& messages)
    {
        if (!messages.is_array()) return;
        std::map<std::string, std::size_t> pending;
        for (const auto& message : messages)
        {
            if (!message.is_object()) continue;
            const auto type = message.value("type", nlohmann::json());
            const auto role = message.value("role", nlohmann::json());
            const auto add = [&pending](const nlohmann::json& id)
            {
                if (id.is_string() && !id.get_ref<const std::string&>().empty())
                    ++pending[id.get<std::string>()];
            };
            const auto complete = [&pending](const nlohmann::json& id)
            {
                if (!id.is_string()) return;
                const auto found = pending.find(id.get<std::string>());
                if (found == pending.end()) return;
                if (--found->second == 0) pending.erase(found);
            };
            // Responses represents each function call/output as its own item.
            if (type == "function_call")
                add(message.value("call_id", nlohmann::json()));
            else if (type == "function_call_output")
                complete(message.value("call_id", nlohmann::json()));
            // Chat Completions may group multiple calls in one assistant item.
            if (role == "assistant" && message.contains("tool_calls")
                && message.at("tool_calls").is_array())
                for (const auto& call : message.at("tool_calls"))
                    if (call.is_object()) add(call.value("id", nlohmann::json()));
            if (role == "tool")
                complete(message.value("tool_call_id", nlohmann::json()));
        }
        if (!pending.empty())
        {
            nlohmann::json ids = nlohmann::json::array();
            for (const auto& [id, count] : pending)
                ids.push_back({{"tool_call_id", id}, {"missing_outputs", count}});
            throw ErrorException(Error{
                "sessions_v2", "validate_tool_history", "validation_error",
                "Model request contains a function call without its tool output",
                {{{"unpaired_tool_calls", std::move(ids)}}}, {}});
        }
    }

    nlohmann::json build_protocol_request(
        const nlohmann::json& protocol,
        const std::string& model_id,
        const nlohmann::json& transcript,
        const nlohmann::json& tools,
        std::string_view context_prompt,
        const nlohmann::json& request_options,
        const std::filesystem::path& workspace_path,
        bool image_enabled)
    {
        using json = nlohmann::json;
        if (!protocol.is_object() || !protocol.contains("request")
            || !protocol.contains("history_rules"))
            throw std::invalid_argument("request protocol has no schema or history rules");
        const auto& schema = protocol.at("request");
        const std::string endpoint = schema.at("endpoint").get<std::string>();
        const std::string input_key = schema.at("input").get<std::string>();
        const std::string context_mode = schema.at("context").get<std::string>();
        const std::string tool_mode = schema.at("tools").get<std::string>();
        if ((input_key != "input" && input_key != "messages")
            || (context_mode != "instructions" && context_mode != "system_message")
            || (tool_mode != "responses" && tool_mode != "chat_completions"))
            throw std::invalid_argument("request schema has an unsupported generic envelope mode");
        if (!tools.is_array() || !request_options.is_object())
            throw std::invalid_argument("tools must be an array and request options an object");

        // The Session does not invent outputs when an earlier Send persisted
        // an incomplete call. Reject locally instead of sending invalid input.
        require_complete_tool_results(transcript);

        json materialized = transcript;
        materialize_asset_images(materialized, protocol, image_enabled);
        auto converted = model_protocol::history::convert(
            protocol.at("history_rules"), endpoint, materialized);
        if (!converted)
            throw ErrorException(convert_error<Error>(std::move(*converted.error)));
        json input = std::move(*converted.value);
        require_complete_tool_results(input);
        (void)workspace_path;
        json body = {{"model", model_id}, {"stream", true}};
        if (!context_prompt.empty())
        {
            if (context_mode == "system_message")
                input.insert(input.begin(),
                    json{{"role", "system"}, {"content", std::string(context_prompt)}});
            else
                body["instructions"] = std::string(context_prompt);
        }
        body[input_key] = std::move(input);
        if (!tools.empty())
        {
            if (tool_mode == "chat_completions")
                body["tools"] = tools;
            else
            {
                json output = json::array();
                for (const auto& tool : tools)
                {
                    if (!tool.is_object() || tool.value("type", "") != "function"
                        || !tool.contains("function") || !tool.at("function").is_object())
                        throw std::invalid_argument("Responses tools must have function definitions");
                    json flattened = tool.at("function");
                    flattened["type"] = "function";
                    output.push_back(std::move(flattened));
                }
                body["tools"] = std::move(output);
            }
        }
        if (schema.contains("stream_options"))
            body["stream_options"] = schema.at("stream_options");
        for (auto it = request_options.begin(); it != request_options.end(); ++it)
        {
            if (body.contains(it.key()))
                throw std::invalid_argument("Request option conflicts with generated envelope: " + it.key());
            body[it.key()] = it.value();
        }
        return body;
    }
}
