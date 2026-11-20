#include "model_text.h"
#include <nlohmann/json.hpp>
#include <algorithm>
#include <regex>
#include <sstream>
#include <string>
#include <string_view>
#include <utility>

#include "model_text.h"

#include <nlohmann/json.hpp>

namespace sessions_v2::model_text
{
// Detect the tool worker's own authoritative model-facing text without
// changing or reserializing its causal result/error envelope.
bool has_native_model_text(const nlohmann::json& result)
{
    if (!result.is_object())
        return false;
    const auto text = result.find("modelText");
    if (text != result.end() && text->is_string())
        return true;
    const auto entries = result.find("results");
    if (entries == result.end() || !entries->is_array())
        return false;
    for (const auto& entry : *entries)
    {
        if (!entry.is_object())
            continue;
        const auto value = entry.find("value");
        if (value != entry.end() && value->is_object())
        {
            const auto native_text = value->find("modelText");
            if (native_text != value->end() && native_text->is_string())
                return true;
        }
        const auto error = entry.find("error");
        if (error == entry.end() || !error->is_object())
            continue;
        const auto data = error->find("data");
        if (data == error->end() || !data->is_array())
            continue;
        for (const auto& datum : *data)
            if (datum.is_object() && datum.contains("modelText") && datum.at("modelText").is_string())
                return true;
    }
    return false;
}
} // namespace sessions_v2::model_text

#include <nlohmann/json.hpp>

namespace sessions_v2::model_text
{
std::string render_ToolCatalog(const nlohmann::json& result)
{
    return "ToolCatalog\nFull result and tool schemas (JSON):\n" +
           result.dump(2, ' ', false, nlohmann::json::error_handler_t::replace) + "\n";
}
} // namespace sessions_v2::model_text


#include <nlohmann/json.hpp>
#include <string>

namespace sessions_v2::model_text
{
namespace
{
using json = nlohmann::json;

std::string text(const json& value)
{
    if (value.is_string())
        return value.get<std::string>();
    return value.dump(2, ' ', false, json::error_handler_t::replace);
}

void append_fields(std::string& out, const json& value, unsigned depth)
{
    const std::string pad(depth * 2, ' ');
    if (value.is_object())
    {
        for (auto it = value.begin(); it != value.end(); ++it)
        {
            if (it.key() == "modelText" || it.key() == "ansiOutput" || it.key() == "terminalOutput")
                continue;
            // An unrecognized tool might carry a picture inside JSON.
            // Its bytes must not be transformed into provider text.
            if (it.key() == "image_url" || it.key() == "data_base64")
            {
                out += pad + it.key() + ": [image attachment]\n";
                continue;
            }
            out += pad + it.key() + ":";
            if (it->is_object() || it->is_array())
            {
                out += '\n';
                append_fields(out, *it, depth + 1);
            }
            else
                out += " " + text(*it) + '\n';
        }
        return;
    }
    if (value.is_array())
    {
        for (std::size_t i = 0; i < value.size(); ++i)
        {
            out += pad + "-";
            if (value.at(i).is_object() || value.at(i).is_array())
            {
                out += '\n';
                append_fields(out, value.at(i), depth + 1);
            }
            else
                out += " " + text(value.at(i)) + '\n';
        }
        return;
    }
    out += pad + text(value) + '\n';
}

std::string error_text(const json& error)
{
    if (!error.is_object())
        return text(error);
    std::string out;
    for (const char* key : {"source", "operation", "type", "message"})
        if (error.contains(key) && error.at(key).is_string())
            out += std::string(key) + ": " + error.at(key).get<std::string>() + '\n';
    if (error.contains("data") && error.at("data").is_array())
        for (const auto& datum : error.at("data"))
            out += "detail: " + text(datum) + '\n';
    if (error.contains("causes") && error.at("causes").is_array())
        for (const auto& cause : error.at("causes"))
            out += "cause:\n" + error_text(cause);
    return out.empty() ? text(error) : out;
}

std::string value_text(const json& value)
{
    if (value.is_object())
    {
        if (value.contains("modelText") && value.at("modelText").is_string())
            return value.at("modelText").get<std::string>();
        if (value.contains("output") && value.at("output").is_string())
        {
            auto result = value.at("output").get<std::string>();
            if (value.contains("metadata") && value.at("metadata").is_object())
            {
                const auto& meta = value.at("metadata");
                if (meta.contains("exitCode") && !meta.at("exitCode").is_null())
                    result += "\nexitCode: " + text(meta.at("exitCode"));
            }
            return result;
        }
        // MCP's standard textual content is already model-ready.
        if (value.contains("content") && value.at("content").is_array())
        {
            std::string result;
            bool all_text = true;
            for (const auto& part : value.at("content"))
            {
                if (!part.is_object() || part.value("type", std::string{}) != "text" ||
                    !part.contains("text") || !part.at("text").is_string())
                {
                    all_text = false;
                    break;
                }
                if (!result.empty())
                    result += '\n';
                result += part.at("text").get<std::string>();
            }
            if (all_text)
                return value.value("isError", false) ? "isError: true\n" + result : result;
        }
        std::string result;
        append_fields(result, value, 0);
        return result;
    }
    if (value.is_array())
    {
        std::string result;
        append_fields(result, value, 0);
        return result;
    }
    return text(value);
}
} // namespace

std::string format_result(const nlohmann::json& result)
{
    if (!result.is_object())
        return value_text(result);
    if (result.value("status", std::string{}) == "error" && result.contains("error") &&
        !result.at("error").is_null())
        return "status: error\n" + error_text(result.at("error"));

    if (result.contains("modelText") && result.at("modelText").is_string())
        return result.at("modelText").get<std::string>();
    if (!result.contains("results") || !result.at("results").is_array())
        return value_text(result);

    const auto& results = result.at("results");
    if (results.empty())
        return "No results";
    std::string out;
    for (std::size_t i = 0; i < results.size(); ++i)
    {
        const auto& entry = results[i];
        if (!out.empty())
            out += "\n\n";
        if (results.size() != 1)
            out += "result " + std::to_string(i + 1) + ":\n";
        if (!entry.is_object())
        {
            out += value_text(entry);
            continue;
        }
        if (entry.contains("error") && !entry.at("error").is_null())
        {
            // A partial failure may carry the tool's complete ordered
            // modelText in HHError.data[0]; do not lose successful items.
            const auto& error = entry.at("error");
            bool partial = false;
            if (error.is_object() && error.contains("data") && error.at("data").is_array())
                for (const auto& datum : error.at("data"))
                    if (datum.is_object() && datum.contains("modelText") && datum.at("modelText").is_string())
                    {
                        out += datum.at("modelText").get<std::string>();
                        partial = true;
                        break;
                    }
            if (!partial)
                out += error_text(error);
        }
        else if (entry.contains("value"))
            out += value_text(entry.at("value"));
        else
            out += value_text(entry);
    }
    return out;
}
} // namespace sessions_v2::model_text

#include <nlohmann/json.hpp>

#include <string>
#include <string_view>

namespace sessions_v2::model_text
{
namespace
{
using json = nlohmann::json;

std::string scalar(const json& value)
{
    // A JSON-looking string is still an opaque MCP text value.
    return value.is_string() ? value.get<std::string>()
                             : value.dump(-1, ' ', false, json::error_handler_t::replace);
}

// Escape XML delimiters in the content itself so a file containing
// </content> cannot impersonate the boundary of the MCP field.
std::string xml_escape(std::string_view text, bool attribute = false)
{
    std::string out;
    out.reserve(text.size());
    constexpr char hex[] = "0123456789ABCDEF";
    for (const unsigned char ch : text)
    {
        switch (ch)
        {
        case '&':
            out += "&amp;";
            break;
        case '<':
            out += "&lt;";
            break;
        case '>':
            out += "&gt;";
            break;
        case '\r':
            out += "&#13;";
            break;
        case '\n':
            if (attribute)
            {
                out += "&#10;";
                break;
            }
            [[fallthrough]];
        case '\t':
            if (attribute)
            {
                out += "&#9;";
                break;
            }
            [[fallthrough]];
        case '"':
            if (attribute)
            {
                out += "&quot;";
                break;
            }
            [[fallthrough]];
        default:
            // XML 1.0 disallows even numeric references to these
            // controls. Keep a readable escaped representation.
            if ((ch < 0x20 && ch != '\t' && ch != '\n' && ch != '\r') || ch == 0x7f)
            {
                out += "\\u00";
                out += hex[ch >> 4];
                out += hex[ch & 0x0f];
            }
            else
                out += static_cast<char>(ch);
            break;
        }
    }
    return out;
}

bool xml_name(std::string_view name)
{
    if (name.empty())
        return false;
    const auto letter = [](unsigned char ch)
    { return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_'; };
    if (!letter(static_cast<unsigned char>(name.front())))
        return false;
    for (const unsigned char ch : name)
        if (!letter(ch) && !(ch >= '0' && ch <= '9') && ch != '-' && ch != '.')
            return false;
    return true;
}

std::string part_type(const json& value)
{
    if (!value.is_object())
        return {};
    const auto it = value.find("type");
    return it != value.end() && it->is_string() ? it->get<std::string>() : "";
}

void append_text_block(std::string& out, std::string_view value, std::string_view indent)
{
    // Delimiters own their lines. Do not indent the text itself:
    // whitespace in a file or an MCP JSON-looking string is data.
    out += '\n';
    out += xml_escape(value);
    if (value.empty() || value.back() != '\n')
        out += '\n';
    out += indent;
}

void append_tag(std::string& out, std::string_view name, const json& value, unsigned depth,
                std::string_view attributes = {});

void append_object(std::string& out, const json& object, unsigned depth)
{
    for (auto it = object.begin(); it != object.end(); ++it)
        append_tag(out, it.key(), it.value(), depth);
}

void append_tag(std::string& out, std::string_view name, const json& value, unsigned depth,
                std::string_view attributes)
{
    const std::string indent(depth * 2, ' ');
    const bool valid = xml_name(name);
    const std::string tag = valid ? std::string(name) : "field";
    out += indent + '<' + tag;
    if (!valid)
        out += " name=\"" + xml_escape(name, true) + '"';
    out += attributes;
    out += '>';

    if (depth > 32)
        append_text_block(out, "[nested value]", indent);
    else if (name == "content" && value.is_array() && value.size() == 1 && value.at(0).is_object() &&
             value.at(0).size() == 2 && part_type(value.at(0)) == "text" && value.at(0).contains("text") &&
             value.at(0).at("text").is_string())
    {
        // Unwrap only MCP's standard content-part wrapper, never a
        // JSON document stored inside the text string itself.
        append_text_block(out, value.at(0).at("text").get_ref<const std::string&>(), indent);
    }
    else if (value.is_string())
    {
        append_text_block(out, value.get_ref<const std::string&>(), indent);
    }
    else if (value.is_object())
    {
        out += '\n';
        if (!value.empty())
            append_object(out, value, depth + 1);
        out += indent;
    }
    else if (value.is_array())
    {
        out += '\n';
        if (!value.empty())
        {
            for (std::size_t index = 0; index < value.size(); ++index)
            {
                const auto& item = value.at(index);
                const std::string index_attr = " index=\"" + std::to_string(index) + '"';
                if (name == "content" && item.is_object() && part_type(item) == "text" && item.size() == 2 &&
                    item.contains("text") && item.at("text").is_string())
                    append_tag(out, "item", item.at("text"), depth + 1, index_attr);
                else if (name == "content" && item.is_object() &&
                         (part_type(item) == "image" || part_type(item) == "input_image" ||
                          part_type(item) == "audio"))
                    append_tag(out, "item", '[' + item.at("type").get<std::string>() + " attachment]",
                               depth + 1, index_attr);
                else
                    append_tag(out, "item", item, depth + 1, index_attr);
            }
        }
        out += indent;
    }
    else
        append_text_block(out, scalar(value), indent);

    out += "</" + tag + ">\n";
}

void append_entry(std::string& out, const json& entry, unsigned depth)
{
    if (!entry.is_object())
    {
        append_tag(out, "value", entry, depth);
        return;
    }
    if (entry.contains("ok"))
        append_tag(out, "ok", entry.at("ok"), depth);
    if (entry.contains("value") && !entry.at("value").is_null())
    {
        const auto& value = entry.at("value");
        if (value.is_object())
            append_object(out, value, depth);
        else
            append_tag(out, "value", value, depth);
    }
    if (entry.contains("error") && !entry.at("error").is_null())
        append_tag(out, "error", entry.at("error"), depth);
    for (auto it = entry.begin(); it != entry.end(); ++it)
        if (it.key() != "ok" && it.key() != "value" && it.key() != "error")
            append_tag(out, it.key(), it.value(), depth);
}
} // namespace

std::string render_mcp(const nlohmann::json& result)
{
    std::string out = "<mcp_result>\n";
    // The native result envelope was parsed by the Session. No recursive
    // parsing is performed on text values, even when they contain JSON.
    if (result.is_object() && result.contains("results") && result.at("results").is_array())
    {
        const auto& entries = result.at("results");
        if (entries.empty())
            append_tag(out, "results", entries, 1);
        else if (entries.size() == 1)
            append_entry(out, entries.at(0), 1);
        else
            for (std::size_t i = 0; i < entries.size(); ++i)
            {
                out += "  <result index=\"" + std::to_string(i) + "\">\n";
                append_entry(out, entries.at(i), 2);
                out += "  </result>\n";
            }
    }
    else if (result.is_object())
        append_object(out, result, 1);
    else
        append_tag(out, "value", result, 1);
    out += "</mcp_result>\n";
    return out;
}
} // namespace sessions_v2::model_text


#include <nlohmann/json.hpp>
#include <algorithm>
#include <sstream>
#include <string>

namespace sessions_v2::detail
{
    namespace
    {
        using json = nlohmann::json;

        std::string inline_value(const json& object, const char* key)
        {
            if (!object.is_object()) return {};
            const auto found = object.find(key);
            if (found == object.end() || found->is_null()) return {};
            std::string input = found->is_string() ? found->get<std::string>() : found->dump();
            // The catalogue is trusted Host data, but its labels are still
            // single-line fields rather than raw model instructions.
            std::string output;
            output.reserve((std::min)(input.size(), std::size_t{512}));
            for (unsigned char ch : input) {
                if (output.size() >= 512) { output += "..."; break; }
                if (ch == '\n' || ch == '\r' || ch == '\t') output.push_back(' ');
                else if (ch >= 0x20 && ch != 0x7f) output.push_back(static_cast<char>(ch));
            }
            return output;
        }

        void field(std::ostringstream& out, std::string_view label,
                   const json& object, const char* key)
        {
            if (!object.is_object() || !object.contains(key) || object.at(key).is_null()) return;
            out << label << ": " << inline_value(object, key) << '\n';
        }

        void list_entry(std::ostringstream& out, const json& entry)
        {
            if (!entry.is_object()) return;
            out << "- " << (inline_value(entry, "id").empty() ? "(unknown id)" : inline_value(entry, "id"));
            const auto name = inline_value(entry, "name");
            if (!name.empty()) out << " | " << name;
            const auto version = inline_value(entry, "version");
            if (!version.empty()) out << " | version " << version;
            if (entry.contains("installed") && entry.at("installed").is_boolean())
                out << " | " << (entry.at("installed").get<bool>() ? "installed" : "not installed");
            for (const char* key : {"capability", "view", "logicMode"}) {
                const auto value = inline_value(entry, key);
                if (!value.empty()) out << " | " << key << "=" << value;
            }
            out << '\n';
            const auto description = inline_value(entry, "description");
            if (!description.empty()) out << "  description: " << description << '\n';
        }

        std::string project(std::string_view name, const json& result)
        {
            std::ostringstream out;
            out << name << '\n';
            // group_result emits an error object instead of a value when the
            // trusted Host rejects a request; keep actionable HHError fields.
            if (result.is_object() && result.value("status", std::string{}) == "error"
                && result.contains("error") && result.at("error").is_object()) {
                const auto& error = result.at("error");
                out << "status: error\n";
                field(out, "type", error, "type");
                field(out, "message", error, "message");
                field(out, "source", error, "source");
                field(out, "operation", error, "operation");
                if (error.contains("data") && error.at("data").is_array())
                    for (const auto& datum : error.at("data")) out << "detail: " << datum.dump() << '\n';
                if (error.contains("causes") && error.at("causes").is_array())
                    for (const auto& cause : error.at("causes")) {
                        if (cause.is_object()) {
                            field(out, "cause", cause, "message");
                            field(out, "cause type", cause, "type");
                        }
                    }
                return out.str();
            }
            if (name == "ExtensionList") {
                const json* entries = nullptr;
                if (result.is_array()) entries = &result;
                else if (result.is_object() && result.contains("extensions")
                    && result.at("extensions").is_array()) entries = &result.at("extensions");
                if (entries) {
                    out << "extensions: " << entries->size() << '\n';
                    for (const auto& entry : *entries) list_entry(out, entry);
                } else {
                    out << "status: unexpected host result\n";
                }
            } else if (name == "ExtensionDeploy") {
                field(out, "extensionId", result, "extensionId");
                field(out, "published", result, "published");
                field(out, "installed", result, "installed");
                if (result.is_object() && result.contains("entries") && result.at("entries").is_array())
                    out << "catalog entries: " << result.at("entries").size() << '\n';
            } else if (name == "ExtensionOpen") {
                field(out, "extensionId", result, "extensionId");
                field(out, "opened", result, "opened");
            }
            return out.str();
        }
    }

    bool project_extension_result_for_model(std::string_view name, nlohmann::json& message)
    {
        if (name != "ExtensionList" && name != "ExtensionDeploy" && name != "ExtensionOpen") return false;
        if (!message.is_object() || message.value("role", std::string{}) != "tool"
            || !message.contains("content") || !message.at("content").is_string()) return false;
        const auto& content = message.at("content").get_ref<const std::string&>();
        const auto original = json::parse(content, nullptr, false);
        if (original.is_discarded()) return false;
        message["content"] = project(name, original);
        return true;
    }
}

namespace sessions_v2::model_text
{
namespace
{
// This two-step Host result projection belongs to the Public dispatch:
// independent leaves must not invoke one another through this workflow.
std::string render_extension(std::string_view name, const nlohmann::json& result)
{
    nlohmann::json message{{"role", "tool"}, {"content", result.dump()}};
    if (detail::project_extension_result_for_model(name, message))
        return message.at("content").get<std::string>();
    return format_result(result);
}
} // namespace

std::string for_tool(std::string_view name, const nlohmann::json& result)
{
    if (name == "ToolCatalog")
        return render_ToolCatalog(result);
    if (name == "ListConversations")
        return "ListConversations\n" + format_result(result) +
               "\nSession status is a snapshot: active or idle.\n";
    if (name == "SendMessage")
        return "SendMessage\n" + format_result(result) +
               "\nReceipt only: admission does not prove the target has read, processed or replied.\n";
    if (name == "ExtensionDeploy" || name == "ExtensionList" || name == "ExtensionOpen")
        return render_extension(name, result);
    // The native tool-result envelope's authoritative modelText wins,
    // including for MCP children. XML is only the MCP fallback for raw
    // structured results without any native model-facing text.
    if (name.starts_with("mcp_"))
        return has_native_model_text(result) ? format_result(result) : render_mcp(result);
    // The caller excludes image-bearing successes before reaching this
    // generic text fallback; no per-tool forwarding wrappers are needed.
    return format_result(result);
}

bool project_named(std::string_view name, nlohmann::json& message)
{
    // Imported MCP aliases always start with mcp_. On history replay,
    // identify them by the paired assistant tool_call rather than trying
    // to guess their type from the tool result's arbitrary JSON fields.
    if (!name.starts_with("mcp_") && name != "ToolCatalog" && name != "ExtensionList" &&
        name != "ExtensionDeploy" && name != "ExtensionOpen" && name != "SendMessage" &&
        name != "ListConversations")
        return false;
    if (!message.is_object() || message.value("role", std::string{}) != "tool" ||
        !message.contains("content") || !message.at("content").is_string())
        return false;
    const auto parsed =
        nlohmann::json::parse(message.at("content").get_ref<const std::string&>(), nullptr, false);
    if (parsed.is_discarded())
        return false;
    message["content"] = for_tool(name, parsed);
    return true;
}
} // namespace sessions_v2::model_text

