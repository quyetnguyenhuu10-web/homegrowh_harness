#include "tool_rules.h"

#include <cstdint>
#include <cstdio>
#include <exception>
#include <array>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

namespace model_protocol::tool_results
{
namespace
{
using json = nlohmann::json;

using detail::RuleFailure;

Error make_error(std::string_view operation, std::string_view type, std::string_view message,
                 json&& facts = json::object())
{
    json::array_t data;
    data.push_back(std::move(facts));
    return {"model_protocol",     std::string(operation), std::string(type),
            std::string(message), std::move(data),        {}};
}

[[noreturn]] void reject(std::string_view message, json&& facts)
{
    throw RuleFailure{
        make_error("validate_tool_result_rules", "validation_error", message, std::move(facts))};
}

bool nonnegative_integer(const json& value)
{
    return value.is_number_unsigned() || (value.is_number_integer() && value.get<std::int64_t>() >= 0);
}

const json& required(const json& object, const char* key)
{
    if (!object.is_object() || !object.contains(key))
        reject("Required tool-result rule field is missing", {{"field", key}});
    return object.at(key);
}

void validate_path(const json& path)
{
    if (!path.is_array())
        reject("Tool-result path must be an array", {{"path", path}});
    for (const auto& step : path)
        if (!step.is_string() && !nonnegative_integer(step))
            reject("Path steps must be strings or nonnegative indices", {{"step", step}});
}

bool known_type(const json& value)
{
    return value.is_string() && (value == "null" || value == "boolean" || value == "number" ||
                                 value == "string" || value == "array" || value == "object");
}

void validate_condition(const json& condition)
{
    validate_path(required(condition, "path"));
    if (condition.size() != 2)
        reject("A predicate requires a path and one operator", {{"condition", condition}});
    for (auto it = condition.begin(); it != condition.end(); ++it)
    {
        if (it.key() == "path" || it.key() == "equals")
            continue;
        if ((it.key() == "exists" && it->is_boolean()) || (it.key() == "type" && known_type(*it)) ||
            (it.key() == "length" && nonnegative_integer(*it)))
            continue;
        reject("Unknown or invalid tool-result predicate", {{"condition", condition}});
    }
}

void validate_configuration(const json& configuration)
{
    const auto& rules = required(configuration, "rules");
    const auto& fields = required(configuration, "remove_fields");
    if (!rules.is_array() || !fields.is_array() ||
        configuration.size() != (configuration.contains("format") ? 3 : 2))
        reject("Tool-result configuration requires rules and remove_fields arrays", {});
    if (configuration.contains("format") && configuration.at("format") != "tagged_text_v1" &&
        configuration.at("format") != "concise_text_v1")
        reject("Unknown tool-result output format", {{"format", configuration.at("format")}});
    for (const auto& field : fields)
        if (!field.is_string())
            reject("Removed field names must be strings", {{"field", field}});
    for (const auto& rule : rules)
    {
        const auto& conditions = required(rule, "when");
        validate_path(required(rule, "text"));
        if (rule.size() != 2 || !conditions.is_array())
            reject("Tool-result rule requires when array and text path", {{"rule", rule}});
        for (const auto& condition : conditions)
            validate_condition(condition);
    }
}

// A missing path differs from a present JSON null.
const json* selected(const json& input, const json& path)
{
    const json* value = &input;
    for (const auto& step : path)
    {
        if (step.is_string())
        {
            if (!value->is_object())
                return nullptr;
            const auto found = value->find(step.get_ref<const std::string&>());
            if (found == value->end())
                return nullptr;
            value = &*found;
        }
        else
        {
            if (!value->is_array())
                return nullptr;
            const auto index = step.get<std::uint64_t>();
            if (index >= value->size())
                return nullptr;
            value = &(*value)[static_cast<json::size_type>(index)];
        }
    }
    return value;
}

bool has_type(const json& value, const json& expected)
{
    if (expected == "number")
        return value.is_number();
    return expected == value.type_name();
}

bool accepts(const json& condition, const json& input)
{
    const auto* value = selected(input, condition.at("path"));
    if (condition.contains("exists"))
        return (value != nullptr) == condition.at("exists").get<bool>();
    if (!value)
        return false;
    if (condition.contains("equals"))
        return *value == condition.at("equals");
    if (condition.contains("type"))
        return has_type(*value, condition.at("type"));
    return value->is_array() && value->size() == condition.at("length").get<std::uint64_t>();
}

bool matches(const json& rule, const json& input)
{
    for (const auto& condition : rule.at("when"))
        if (!accepts(condition, input))
            return false;
    return true;
}

bool remove_fields(json& value, const json& fields)
{
    bool changed = false;
    if (value.is_object())
    {
        for (const auto& field : fields)
            changed = value.erase(field.get_ref<const std::string&>()) != 0 || changed;
        for (auto& entry : value.items())
            changed = remove_fields(entry.value(), fields) || changed;
    }
    else if (value.is_array())
    {
        for (auto& entry : value)
            changed = remove_fields(entry, fields) || changed;
    }
    return changed;
}

// Only the text sent to the model is reduced. The original event, DB
// snapshot and UI result keep every field for diagnostics and replay.
// Exclude transport/display scaffolding, NEVER resource locators such
// as filePath, path, terminalId, logPath or diagnostic error.data.
bool model_irrelevant(std::string_view key)
{
    constexpr std::array<std::string_view, 19> names{
        "call_id",    "callId",      "ansiOutput", "terminalOutput", "modelText", "requestId", "request_id",
        "timestamp",  "startedAt",   "finishedAt", "durationMs",     "elapsedMs", "pty",       "pid",
        "stackTrace", "transportId", "sessionId",  "createdAt",      "updatedAt"};
    for (const auto name : names)
        if (name == key)
            return true;
    return false;
}

json model_fields(const json& source, unsigned depth = 0)
{
    if (source.is_array())
    {
        json items = json::array();
        for (const auto& value : source)
            items.push_back(model_fields(value, depth + 1));
        return items;
    }
    if (!source.is_object())
        return source;
    // HHError is a six-field native error contract, not display
    // scaffolding. A projected tool failure must retain the exact
    // source/operation and nested causes so the model can distinguish
    // sandbox permission failures from npm's own exit diagnostics.
    if (source.contains("source") && source.contains("operation") && source.contains("type") &&
        source.contains("message") && source.contains("data") && source.contains("causes"))
        return source;
    json object = json::object();
    for (auto item = source.begin(); item != source.end(); ++item)
    {
        if (model_irrelevant(item.key()))
            continue;
        // The standalone result body may describe actual tool/version
        // facts. Strip these names only on a correlated tool envelope.
        if ((item.key() == "tool" || item.key() == "version") &&
            (source.contains("call_id") || source.contains("callId")))
            continue;
        object[item.key()] = model_fields(item.value(), depth + 1);
    }
    return object;
}

std::string compact_body(const json& original)
{
    if (original.is_object())
    {
        if (const auto found = original.find("modelText"); found != original.end() && found->is_string())
            return found->get<std::string>();
    }
    const auto reduced = model_fields(original);
    if (reduced.is_object() && reduced.empty())
        return "ok";
    if (reduced.is_object() && reduced.size() == 1 && reduced.contains("output") &&
        reduced.at("output").is_string())
    {
        std::string text = reduced.at("output").get<std::string>();
        if (original.is_object() && original.contains("metadata") && original.at("metadata").is_object())
        {
            const auto& meta = original.at("metadata");
            if (meta.contains("exitCode") && !meta.at("exitCode").is_null())
            {
                if (!text.empty() && text.back() != '\n')
                    text += '\n';
                text += "exitCode: " + meta.at("exitCode").dump() + '\n';
            }
            if (meta.value("truncated", false))
                text += "\n(Output truncated)\n";
        }
        return text;
    }
    if (reduced.is_string())
        return reduced.get<std::string>();
    return reduced.dump(2, ' ', false, json::error_handler_t::replace);
}

std::string concise_text(const json& input);

// Screenshot results can carry a text part beside a real input_image.
// Session moves that image to a separate provider content part and
// leaves only an attachment marker in Execute's textual child record.
// Never serialize image payloads as tool-result text.
std::optional<std::string> multimodal_text(const json& input)
{
    if (!input.is_array() || input.empty())
        return std::nullopt;
    for (const auto& part : input)
    {
        if (!part.is_object() || !part.contains("type") || !part.at("type").is_string())
            return std::nullopt;
        const auto& type = part.at("type").get_ref<const std::string&>();
        if (type == "input_image")
        {
            if (!part.value("attached", false))
                return std::nullopt;
        }
        else if ((type != "input_text" && type != "text") || !part.contains("text") ||
                 !part.at("text").is_string())
            return std::nullopt;
    }
    std::string out;
    for (const auto& part : input)
    {
        if (!out.empty())
            out += "\n";
        if (part.at("type") == "input_image")
        {
            out += "[image attached]";
            continue;
        }
        const auto& raw = part.at("text").get_ref<const std::string&>();
        const auto parsed = json::parse(raw, nullptr, false);
        out += parsed.is_discarded() ? raw : concise_text(parsed);
    }
    return out;
}

// Execute returns one provider result wrapping an ordered collection of
// child tool results. Prefer Session's authoritative modelText. Older
// snapshots without that field retain structural child projection.
std::optional<std::string> batch_text(const json& input)
{
    if (!input.is_object() || !input.contains("results") || !input.at("results").is_array() ||
        input.at("results").size() != 1)
        return std::nullopt;
    const auto& parent = input.at("results").at(0);
    if (!parent.is_object() || !parent.contains("ok") || parent.at("ok") != true ||
        !parent.contains("value") || !parent.at("value").is_object())
        return std::nullopt;
    const auto& value = parent.at("value");
    // Session's Execute owner already rendered each child through its
    // dedicated modelText formatter. Do not recompute that text from
    // structured child records, which may flatten tool-specific data.
    if (value.contains("modelText") && value.at("modelText").is_string())
        return value.at("modelText").get<std::string>();
    if (!value.contains("results") || !value.at("results").is_array() || value.at("results").empty())
        return std::nullopt;
    const auto& children = value.at("results");
    for (const auto& child : children)
        if (!child.is_object() || child.size() != 3 || !child.contains("id") || !child.at("id").is_string() ||
            !child.contains("tool") || !child.at("tool").is_string() || !child.contains("result"))
            return std::nullopt;

    std::string out;
    for (const auto& child : children)
    {
        if (!out.empty())
            out += "\n\n";
        out += "[" + child.at("id").get<std::string>() + "] " + child.at("tool").get<std::string>() + "\n";
        out += concise_text(child.at("result"));
    }
    return out;
}

std::string concise_text(const json& input)
{
    // group_result publishes a structured HHError for DB/UI. The
    // provider-facing copy must be readable text, not a JSON dump.
    // This applies to native Execute validation errors as well as
    // other tools that return the standard status/error envelope.
    if (input.is_object() && input.value("status", std::string{}) == "error" && input.contains("error") &&
        input.at("error").is_object())
    {
        const auto& failure = input.at("error");
        if (failure.contains("message") && failure.at("message").is_string())
        {
            std::string out = "status: error\n";
            for (const char* key : {"source", "operation", "type", "message"})
                if (failure.contains(key) && failure.at(key).is_string())
                    out += std::string(key) + ": " + failure.at(key).get<std::string>() + "\n";
            if (failure.contains("data") && failure.at("data").is_array())
                for (const auto& item : failure.at("data"))
                    out += "detail: " + compact_body(item) + "\n";
            if (failure.contains("causes") && failure.at("causes").is_array())
                for (const auto& cause : failure.at("causes"))
                    out += "cause: " + compact_body(cause) + "\n";
            return out;
        }
    }
    if (auto batch = batch_text(input))
        return *batch;
    if (auto multimodal = multimodal_text(input))
        return *multimodal;
    if (!input.is_object() || !input.contains("results") || !input.at("results").is_array())
        return compact_body(input);
    const auto& results = input.at("results");
    if (results.empty())
        return "No results";
    std::string out;
    for (json::size_type i = 0; i < results.size(); ++i)
    {
        const auto& entry = results[i];
        if (!out.empty())
            out += "\n\n";
        if (results.size() > 1)
            out += "result " + std::to_string(i + 1) + ":\n";
        if (!entry.is_object())
        {
            out += compact_body(entry);
            continue;
        }
        const bool failed = entry.contains("ok") && entry.at("ok") == false;
        if (failed && entry.contains("error") && !entry.at("error").is_null())
        {
            const auto& failure = entry.at("error");
            if (failure.is_object() && failure.contains("data") && failure.at("data").is_array())
            {
                // Batch tools pre-format successes and failures in
                // order; surface that text rather than duplicate it.
                for (const auto& data : failure.at("data"))
                    if (data.is_object() && data.contains("modelText") && data.at("modelText").is_string())
                    {
                        out += data.at("modelText").get<std::string>();
                        goto done;
                    }
            }
            out += compact_body(failure);
        }
        else if (entry.contains("value"))
            out += compact_body(entry.at("value"));
        else
            out += compact_body(entry);
    done:;
    }
    return out;
}

std::string xml_escape(std::string_view input)
{
    std::string text;
    text.reserve(input.size());
    for (const unsigned char character : input)
    {
        switch (character)
        {
        case '&':
            text += "&amp;";
            break;
        case '<':
            text += "&lt;";
            break;
        case '>':
            text += "&gt;";
            break;
        case '"':
            text += "&quot;";
            break;
        case '\r':
            text += "&#13;";
            break;
        default:
            text.push_back(static_cast<char>(character));
            break;
        }
    }
    return text;
}

bool xml_safe(std::string_view text)
{
    for (const unsigned char c : text)
        if ((c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == 0x7f)
            return false;
    return true;
}

bool xml_tag_name(std::string_view name)
{
    if (name.empty())
        return false;
    const auto starter = [](unsigned char c)
    { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'; };
    if (!starter(static_cast<unsigned char>(name.front())))
        return false;
    for (const unsigned char c : name)
        if (!starter(c) && !(c >= '0' && c <= '9') && c != '-' && c != '.')
            return false;
    return true;
}

void append_tagged(std::string& out, const json& value, std::string_view tag, std::string_view attrs,
                   unsigned depth)
{
    if (depth > 128)
        throw std::runtime_error("Tool-result JSON nesting exceeds tagged text depth limit");
    out += '<';
    out += tag;
    out += attrs;
    out += " type=\"";
    out += value.type_name();
    if (value.is_string() && !xml_safe(value.get_ref<const std::string&>()))
        out += "\" encoding=\"json";
    out += "\">";
    if (value.is_object())
    {
        for (auto it = value.begin(); it != value.end(); ++it)
        {
            out += '\n';
            const std::string& key = it.key();
            if (xml_tag_name(key))
                append_tagged(out, it.value(), key, "", depth + 1);
            else if (xml_safe(key))
            {
                std::string name_attr = " name=\"" + xml_escape(key) + "\"";
                append_tagged(out, it.value(), "field", name_attr, depth + 1);
            }
            else
            {
                std::string name_attr = " name_json=\"" + xml_escape(json(key).dump()) + "\"";
                append_tagged(out, it.value(), "field", name_attr, depth + 1);
            }
        }
        if (!value.empty())
            out += '\n';
    }
    else if (value.is_array())
    {
        for (json::size_type i = 0; i < value.size(); ++i)
        {
            out += '\n';
            const std::string index = " index=\"" + std::to_string(i) + "\"";
            append_tagged(out, value[i], "item", index, depth + 1);
        }
        if (!value.empty())
            out += '\n';
    }
    else if (value.is_string())
    {
        // Normal output retains readable real newlines; JSON encoding
        // is used only for controls illegal in XML (e.g. ANSI ESC).
        const auto& plain = value.get_ref<const std::string&>();
        if (xml_safe(plain))
            out += xml_escape(plain);
        else
            out += xml_escape(value.dump());
    }
    else
        out += value.dump();
    out += "</";
    out += tag;
    out += '>';
}
} // namespace

namespace detail
{
void validate_rules(const json& config) { validate_configuration(config); }

Result<std::string> project_validated(const json& configuration, std::string_view content)
{
    auto input = json::parse(content, nullptr, false);
    if (input.is_discarded())
        return Result<std::string>::success(std::string(content));
    if (configuration.value("format", std::string()) == "tagged_text_v1")
    {
        remove_fields(input, configuration.at("remove_fields"));
        std::string text;
        text.reserve(content.size() + content.size() / 4);
        append_tagged(text, input, "tool_result", " format=\"tagged_text_v1\"", 0);
        return Result<std::string>::success(std::move(text));
    }
    if (configuration.value("format", std::string()) == "concise_text_v1")
    {
        // Execute now supplies authoritative child-by-child modelText.
        // Old batches without that field still use the structural
        // child projection in batch_text().
        if (auto batch = batch_text(input))
            return Result<std::string>::success(std::move(*batch));
        for (const auto& rule : configuration.at("rules"))
        {
            if (!matches(rule, input))
                continue;
            const auto* value = selected(input, rule.at("text"));
            if (!value || !value->is_string())
                return Result<std::string>::failure(make_error("project_tool_result", "validation_error",
                                                               "Matched text path must select a string",
                                                               {{"path", rule.at("text")}}));
            return Result<std::string>::success(value->get<std::string>());
        }
        remove_fields(input, configuration.at("remove_fields"));
        return Result<std::string>::success(concise_text(input));
    }
    const auto& rules = configuration.at("rules");
    for (json::size_type index = 0; index < rules.size(); ++index)
    {
        const auto& rule = rules[index];
        if (!matches(rule, input))
            continue;
        const auto* text = selected(input, rule.at("text"));
        if (!text || !text->is_string())
            return Result<std::string>::failure(make_error(
                "project_tool_result", "validation_error", "Matched text path must select a string",
                {{"rule_index", index}, {"path", rule.at("text")}, {"missing", text == nullptr}}));
        return Result<std::string>::success(text->get<std::string>());
    }
    if (remove_fields(input, configuration.at("remove_fields")))
        return Result<std::string>::success(input.dump());
    return Result<std::string>::success(std::string(content));
}
} // namespace detail
} // namespace model_protocol::tool_results
