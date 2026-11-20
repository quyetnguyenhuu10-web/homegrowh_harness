#include <model_protocol>

#include <stdexcept>
#include <string>
#include <string_view>

namespace model_protocol::output_images
{
namespace
{
using json = nlohmann::json;

Error issue(std::string_view operation, std::string_view kind, const std::string& message)
{
    return {"model_protocol", std::string(operation), std::string(kind), message, {}, {}};
}

void check_path(const json& path)
{
    if (!path.is_array() || path.empty())
        throw std::invalid_argument("Image output selector must be a nonempty path array");
    for (const auto& step : path)
        if (!(step.is_string() && !step.get_ref<const std::string&>().empty()) &&
            !(step.is_number_unsigned()))
            throw std::invalid_argument("Image output path must contain keys or unsigned indices");
}

const json* at_path(const json& root, const json& path)
{
    const json* current = &root;
    for (const auto& step : path)
    {
        if (step.is_string() && current->is_object())
        {
            auto found = current->find(step.get_ref<const std::string&>());
            if (found == current->end())
                return nullptr;
            current = &*found;
        }
        else if (step.is_number_unsigned() && current->is_array() &&
                 step.get<std::size_t>() < current->size())
            current = &current->at(step.get<std::size_t>());
        else
            return nullptr;
    }
    return current;
}

void check_predicate(const json& predicate)
{
    if (!predicate.is_object() || predicate.size() != 2 || !predicate.contains("path") ||
        !predicate.contains("equals"))
        throw std::invalid_argument("Image output predicate needs path and equals");
    check_path(predicate.at("path"));
}

bool matches(const json& root, const json& predicate)
{
    const json* selected = at_path(root, predicate.at("path"));
    return selected && *selected == predicate.at("equals");
}

void check_case(const json& rule)
{
    if (!rule.is_object() || rule.size() < 5 || rule.size() > 7 || !rule.contains("event") ||
        !rule.contains("items") || !rule.contains("item_when") || !rule.contains("payload") ||
        !rule.contains("encoding"))
        throw std::invalid_argument("Invalid image output case");
    for (const auto& [field, _] : rule.items())
        if (field != "event" && field != "items" && field != "item_when" && field != "exclude" &&
            field != "payload" && field != "identity" && field != "encoding")
            throw std::invalid_argument("Unknown image output case field: " + field);
    check_predicate(rule.at("event"));
    check_predicate(rule.at("item_when"));
    const auto& items = rule.at("items");
    if (!items.is_object() || items.size() != 2 || !items.contains("path") || !items.contains("array") ||
        !items.at("array").is_boolean())
        throw std::invalid_argument("Image output items needs path and array flag");
    check_path(items.at("path"));
    check_path(rule.at("payload"));
    if (rule.contains("identity"))
        check_path(rule.at("identity"));
    if (!rule.at("encoding").is_string() || rule.at("encoding") != "base64")
        throw std::invalid_argument("Image output encoding is unsupported");
    if (rule.contains("exclude"))
    {
        if (!rule.at("exclude").is_array())
            throw std::invalid_argument("Image output exclude must be an array");
        for (const auto& predicate : rule.at("exclude"))
            check_predicate(predicate);
    }
}

void check_rules(const json& configuration)
{
    if (!configuration.is_object() || configuration.size() < 1 || configuration.size() > 2 ||
        !configuration.contains("cases") || !configuration.at("cases").is_array())
        throw std::invalid_argument("Image output DSL needs cases array");
    for (const auto& [field, _] : configuration.items())
        if (field != "cases" && field != "activity_cases")
            throw std::invalid_argument("Unknown image output DSL field: " + field);
    for (const auto& rule : configuration.at("cases"))
        check_case(rule);
    if (configuration.contains("activity_cases"))
    {
        if (!configuration.at("activity_cases").is_array())
            throw std::invalid_argument("Image activity cases must be an array");
        for (const auto& rule : configuration.at("activity_cases"))
        {
            if (!rule.is_object() || !rule.contains("event") || !rule.contains("identity") ||
                !rule.contains("status") || !rule.at("status").is_string() ||
                (rule.at("status") != "running" && rule.at("status") != "generating" &&
                 rule.at("status") != "failed"))
                throw std::invalid_argument("Invalid image activity case");
            for (const auto& [field, _] : rule.items())
                if (field != "event" && field != "item_when" && field != "identity" && field != "status")
                    throw std::invalid_argument("Unknown image activity field: " + field);
            check_predicate(rule.at("event"));
            check_path(rule.at("identity"));
            if (rule.contains("item_when"))
                check_predicate(rule.at("item_when"));
        }
    }
}

void collect_item(const json& item, const json& rule, json& output)
{
    if (!item.is_object() || !matches(item, rule.at("item_when")))
        return;
    if (rule.contains("exclude"))
        for (const auto& exclude : rule.at("exclude"))
            if (matches(item, exclude))
                return;
    const json* payload = at_path(item, rule.at("payload"));
    if (!payload || payload->is_null())
        return;
    if (!payload->is_string() || payload->get_ref<const std::string&>().empty())
        throw std::runtime_error("Matched provider image payload is not a nonempty string");
    json image{{"encoding", rule.at("encoding")}, {"data", *payload}};
    if (rule.contains("identity"))
    {
        const json* identity = at_path(item, rule.at("identity"));
        if (identity && !identity->is_null())
        {
            if (!identity->is_string())
                throw std::runtime_error("Matched provider image identity is not a string");
            if (!identity->get_ref<const std::string&>().empty())
                image["id"] = *identity;
        }
    }
    output.push_back(std::move(image));
}
} // namespace

Result<void> validate(const nlohmann::json& configuration)
{
    try
    {
        check_rules(configuration);
        return Result<void>::success();
    }
    catch (const std::exception& error)
    {
        return Result<void>::failure(issue("validate_output_images", "configuration_error", error.what()));
    }
}

Result<nlohmann::json> project(const nlohmann::json& configuration, const nlohmann::json& event)
{
    auto checked = validate(configuration);
    if (checked.error)
        return Result<json>::failure(std::move(*checked.error));
    json output = json::array();
    try
    {
        for (const auto& rule : configuration.at("cases"))
        {
            if (!matches(event, rule.at("event")))
                continue;
            const auto& descriptor = rule.at("items");
            const json* items = at_path(event, descriptor.at("path"));
            if (!items || items->is_null())
                continue;
            if (descriptor.at("array") == true)
            {
                if (!items->is_array())
                    throw std::runtime_error("Matched image output items are not an array");
                for (const auto& item : *items)
                    collect_item(item, rule, output);
            }
            else
                collect_item(*items, rule, output);
        }
        return Result<json>::success(std::move(output));
    }
    catch (const std::exception& error)
    {
        return Result<json>::failure(issue("project_output_images", "protocol_error", error.what()));
    }
}
Result<nlohmann::json> project_activity(const nlohmann::json& configuration, const nlohmann::json& event)
{
    auto checked = validate(configuration);
    if (checked.error)
        return Result<json>::failure(std::move(*checked.error));
    try
    {
        json result = json::array();
        if (!configuration.contains("activity_cases"))
            return Result<json>::success(std::move(result));
        for (const auto& rule : configuration.at("activity_cases"))
        {
            if (!matches(event, rule.at("event")))
                continue;
            if (rule.contains("item_when") && !matches(event, rule.at("item_when")))
                continue;
            const json* id = at_path(event, rule.at("identity"));
            if (!id || !id->is_string() || id->get_ref<const std::string&>().empty())
                throw std::runtime_error("Matched image activity has no identity");
            result.push_back({{"id", *id}, {"status", rule.at("status")}});
            break; // one activity transition per source event
        }
        return Result<json>::success(std::move(result));
    }
    catch (const std::exception& error)
    {
        return Result<json>::failure(issue("project_image_activity", "protocol_error", error.what()));
    }
}
} // namespace model_protocol::output_images
