#include "extension_result_text.h"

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
