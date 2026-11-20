#include "config_parser.h"
#include <error/error.shared_leaf.h>

#include <cstdint>
#include <algorithm>
#include <cctype>
#include <filesystem>
#include <fstream>
#include <limits>
#include <iterator>
#include <cerrno>
#include <stdexcept>
#include <string>
#include <utility>

namespace sessions_v2_runtime
{
namespace
{
using json = nlohmann::json;
const json& required_field(const json& object, const char* key);
std::string required_string(const json& object, const char* key, bool allow_empty);

struct SelectedProtocol
{
    sessions_v2::TransportProvider transport;
    json request_options = json::object();
    json request_protocol = json::object();
};

json read_rule(const std::filesystem::path& file_path)
{
    errno = 0;
    std::ifstream file(file_path, std::ios::binary);
    if (!file)
        throw sessions_v2::ErrorException(
            sessions_v2::Error{"sessions_v2",
                               "read_protocol",
                               "io_error",
                               std::error_code(errno, std::generic_category()).message(),
                               {{{"api", "ifstream::open"},
                                 {"code", errno},
                                 {"category", "generic"},
                                 {"path", file_path.string()},
                                 {"state", static_cast<int>(file.rdstate())}}},
                               {}});
    const std::string source((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
    if (file.bad())
        throw sessions_v2::ErrorException(
            sessions_v2::Error{"sessions_v2",
                               "read_protocol",
                               "io_error",
                               std::error_code(errno, std::generic_category()).message(),
                               {{{"api", "ifstream::read"},
                                 {"code", errno},
                                 {"category", "generic"},
                                 {"path", file_path.string()},
                                 {"state", static_cast<int>(file.rdstate())}}},
                               {}});
    auto parsed = json::parse(source);
    if (!parsed.is_object())
        throw std::invalid_argument("Protocol rule must be a JSON object: " + file_path.string());
    return parsed;
}

SelectedProtocol resolve_protocol(const json& config, const json& model)
{
    const auto path =
        std::filesystem::u8path(required_string(required_field(config, "protocol"), "registry_path", false));
    const auto registry = read_rule(path);
    if (!registry.is_object() || !registry.contains("protocols") || !registry.at("protocols").is_object())
        throw std::invalid_argument("Invalid protocol registry");
    const auto matched = required_string(model, "protocol_id", false);
    (void)required_string(model, "provider_id", false);
    if (required_string(model, "transport_id", false) != "http_sse")
        throw std::invalid_argument("Unsupported model transport_id");
    if (!registry.at("protocols").contains(matched))
        throw std::invalid_argument("Unknown model.protocol_id: " + matched);
    const auto& protocol = registry.at("protocols").at(matched);
    auto parsed = sessions_v2::transport_from_name(required_string(protocol, "transport_provider", false));
    if (parsed.error)
        throw sessions_v2::ErrorException(
            sessions_v2::detail::convert_error<sessions_v2::Error>(std::move(*parsed.error)));
    SelectedProtocol result{*parsed.value, json::object()};
    if (!protocol.contains("request") || !protocol.at("request").is_object())
        throw std::invalid_argument("Selected protocol has no request schema");
    const auto& schema = protocol.at("request");
    const auto endpoint_key = required_string(schema, "endpoint", false);
    const auto root = path.parent_path();
    const auto history_path = root / std::filesystem::u8path(required_string(protocol, "history", false));
    const auto usage_path = root / std::filesystem::u8path(required_string(protocol, "usage", false));
    auto history_rules = read_rule(history_path.lexically_normal());
    auto usage_rules = read_rule(usage_path.lexically_normal());
    auto tool_result_rules =
        read_rule((root / std::filesystem::u8path(required_string(registry, "tool_results", false)))
                      .lexically_normal());
    if (!history_rules.contains(endpoint_key) || !usage_rules.contains(endpoint_key))
        throw std::invalid_argument("Selected protocol has no matching history/usage endpoint rules");
    result.request_protocol = {{"request", schema},
                               {"history_rules", std::move(history_rules)},
                               {"usage_rules", std::move(usage_rules)},
                               {"tool_result_rules", std::move(tool_result_rules)}};
    if (protocol.contains("tools_use"))
    {
        const auto tool_path =
            root / std::filesystem::u8path(required_string(protocol, "tools_use", false));
        auto tool_rules = read_rule(tool_path.lexically_normal());
        if (!tool_rules.contains(endpoint_key) || !tool_rules.at(endpoint_key).is_object() ||
            !tool_rules.at(endpoint_key).contains("stream") ||
            !tool_rules.at(endpoint_key).at("stream").is_object() ||
            !tool_rules.at(endpoint_key).at("stream").value("mode", json()).is_string())
            throw std::invalid_argument("Selected protocol has no matching tools_use stream rule");
        result.request_protocol["tool_use_rules"] = std::move(tool_rules.at(endpoint_key));
    }
    if (registry.contains("output_images"))
    {
        const auto output_rules =
            read_rule((root / std::filesystem::u8path(required_string(registry, "output_images", false)))
                          .lexically_normal());
        if (!output_rules.contains("protocols") || !output_rules.at("protocols").is_object() ||
            !output_rules.contains("rule_sets") || !output_rules.at("rule_sets").is_object())
            throw std::invalid_argument("Invalid image output protocol DSL registry");
        const auto it = output_rules.at("protocols").find(matched);
        if (it != output_rules.at("protocols").end())
        {
            if (!it->is_string() || !output_rules.at("rule_sets").contains(it->get<std::string>()))
                throw std::invalid_argument("Invalid selected image output DSL rule set");
            result.request_protocol["output_image_rules"] =
                output_rules.at("rule_sets").at(it->get<std::string>());
        }
    }
    if (model.contains("reasoning_effort") && !model.at("reasoning_effort").is_null())
    {
        const auto effort = required_string(model, "reasoning_effort", false);
        if (!protocol.contains("reasoning_effort"))
            throw std::invalid_argument("Selected protocol does not support reasoning_effort");
        const auto& mapping = protocol.at("reasoning_effort");
        if (!mapping.is_object() || !mapping.contains("allowed") || !mapping.at("allowed").is_array() ||
            !mapping.contains("path") || !mapping.at("path").is_array() || mapping.at("path").empty())
            throw std::invalid_argument("Invalid reasoning_effort mapping");
        bool allowed = false;
        for (const auto& candidate : mapping.at("allowed"))
            if (candidate.is_string() && candidate == effort)
                allowed = true;
        if (!allowed)
            throw std::invalid_argument("reasoning_effort is unsupported for this protocol: " + effort);
        json* target = &result.request_options;
        for (std::size_t i = 0; i < mapping.at("path").size(); ++i)
        {
            const auto& segment = mapping.at("path")[i];
            if (!segment.is_string() || segment.get<std::string>().empty())
                throw std::invalid_argument("reasoning_effort mapping has invalid path segment");
            const auto key = segment.get<std::string>();
            if (i + 1 == mapping.at("path").size())
                (*target)[key] = effort;
            else
                target = &(*target)[key];
        }
    }
    return result;
}

const nlohmann::json& required_field(const nlohmann::json& object, const char* key)
{
    if (!object.is_object())
        throw std::invalid_argument("session config must be an object");

    const auto found = object.find(key);
    if (found == object.end())
    {
        throw std::invalid_argument(std::string("missing session config field: ") + key);
    }
    return *found;
}

std::string required_string(const nlohmann::json& object, const char* key, bool allow_empty = false)
{
    const nlohmann::json& value = required_field(object, key);
    if (!value.is_string())
    {
        throw std::invalid_argument(std::string(key) + " must be a string");
    }

    std::string result = value.get<std::string>();
    if (!allow_empty && result.empty())
    {
        throw std::invalid_argument(std::string(key) + " must not be empty");
    }
    return result;
}

std::uint64_t required_uint64(const nlohmann::json& object, const char* key)
{
    const nlohmann::json& value = required_field(object, key);
    if (value.is_number_unsigned())
        return value.get<std::uint64_t>();

    if (value.is_number_integer())
    {
        const std::int64_t signed_value = value.get<std::int64_t>();
        if (signed_value >= 0)
            return static_cast<std::uint64_t>(signed_value);
    }

    throw std::invalid_argument(std::string(key) + " must be an unsigned integer");
}

int required_int(const nlohmann::json& object, const char* key)
{
    const nlohmann::json& value = required_field(object, key);
    if (!value.is_number_integer())
    {
        throw std::invalid_argument(std::string(key) + " must be an integer");
    }

    const std::int64_t result = value.get<std::int64_t>();
    if (result < (std::numeric_limits<int>::min)() || result > (std::numeric_limits<int>::max)())
    {
        throw std::out_of_range(std::string(key) + " does not fit int");
    }
    return static_cast<int>(result);
}

nlohmann::json required_array(const nlohmann::json& object, const char* key)
{
    const nlohmann::json& value = required_field(object, key);
    if (!value.is_array())
    {
        throw std::invalid_argument(std::string(key) + " must be an array");
    }
    return value;
}

} // namespace

sessions_v2::SessionConfig parse_session_config(nlohmann::json&& input)
{
    sessions_v2::SessionConfig config;
    for (const auto& field : input.items())
        if (field.key() != "model" && field.key() != "conversation" && field.key() != "tools" &&
            field.key() != "context" && field.key() != "runtime" && field.key() != "protocol")
            throw sessions_v2::ErrorException(sessions_v2::Error{"sessions_v2",
                                                                 "parse_session_config",
                                                                 "configuration_error",
                                                                 "Unknown Session V2 config group",
                                                                 {{{"field", field.key()}}},
                                                                 {}});
    if (!input.is_object() || !input.contains("model"))
        throw sessions_v2::ErrorException(
            sessions_v2::Error{"sessions_v2",
                               "parse_session_config",
                               "configuration_error",
                               "Session V2 requires grouped model/conversation/tools/context/runtime config",
                               {},
                               {}});

    {
        const auto& model = required_field(input, "model");
        const auto& conversation = required_field(input, "conversation");
        const auto& tools = required_field(input, "tools");
        const auto& context = required_field(input, "context");
        const auto& runtime = required_field(input, "runtime");
        auto protocol = resolve_protocol(input, model);
        config.provider = protocol.transport;
        config.request_options = std::move(protocol.request_options);
        config.request_protocol = std::move(protocol.request_protocol);
        config.credential_signature = required_string(model, "credential_signature");
        config.endpoint = required_string(model, "url");
        config.model_id = required_string(model, "id");
        if (model.contains("transcript"))
        {
            if (!model.at("transcript").is_boolean())
                throw std::invalid_argument("model.transcript must be boolean");
            config.transcript = model.at("transcript").get<bool>();
        }
        if (model.contains("multimodal"))
        {
            const auto& modalities = model.at("multimodal");
            if (!modalities.is_array())
                throw std::invalid_argument("model.multimodal must be an array");
            for (const auto& modality : modalities)
            {
                if (!modality.is_string() ||
                    (modality != "image" && modality != "video" && modality != "audio"))
                    throw std::invalid_argument("model.multimodal contains an unknown modality");
                if (std::find(config.model_multimodal.begin(), config.model_multimodal.end(), modality) !=
                    config.model_multimodal.end())
                    throw std::invalid_argument("model.multimodal must not contain duplicates");
                config.model_multimodal.push_back(modality);
            }
        }
        config.history = required_array(conversation, "history");
        config.session_current = required_field(conversation, "current");
        config.compaction_prompt = required_string(conversation, "compaction_prompt", true);
        if (conversation.contains("context_prompt"))
            config.context_prompt = required_string(conversation, "context_prompt", true);
        if (conversation.contains("terminal_owner_id"))
        {
            config.terminal_owner_id = required_string(conversation, "terminal_owner_id");
            if (config.terminal_owner_id.size() > 160 ||
                config.terminal_owner_id.find('\0') != std::string::npos ||
                config.terminal_owner_id.find('\r') != std::string::npos ||
                config.terminal_owner_id.find('\n') != std::string::npos)
                throw std::invalid_argument("Invalid terminal_owner_id");
        }
        if (conversation.contains("conversation_db_path"))
        {
            config.conversation_db_path =
                std::filesystem::u8path(required_string(conversation, "conversation_db_path"));
            if (!config.conversation_db_path.is_absolute())
                throw std::invalid_argument("conversation_db_path must be absolute");
        }
        if (conversation.contains("conversation_id"))
            config.conversation_id = required_string(conversation, "conversation_id");
        if (conversation.contains("terminal_delta_endpoint"))
            config.terminal_delta_endpoint = required_string(conversation, "terminal_delta_endpoint");
        if (conversation.contains("terminal_delta_address"))
            config.terminal_delta_address = required_string(conversation, "terminal_delta_address");
        if (config.terminal_delta_endpoint.empty() != config.terminal_delta_address.empty() ||
            (!config.terminal_delta_address.empty() &&
             (config.conversation_id.empty() || config.conversation_id != config.terminal_owner_id ||
              config.terminal_delta_address.size() > 128)))
            throw std::invalid_argument("Invalid trusted terminal delta route or conversation identity");
        if (conversation.contains("mcp_endpoint"))
            config.mcp_endpoint = required_string(conversation, "mcp_endpoint");
        if (conversation.contains("mcp_address"))
            config.mcp_address = required_string(conversation, "mcp_address");
        config.tool_definitions = required_array(tools, "definitions");
        if (tools.contains("groups"))
        {
            if (!tools.at("groups").is_object())
                throw std::invalid_argument("tools.groups must be an object");
            config.tool_groups = tools.at("groups");
        }
        config.tool_result_timeout_ms = required_int(tools, "result_timeout_ms");
        config.context_limit = required_uint64(context, "limit_tokens");
        config.compact_threshold = required_uint64(context, "compact_threshold_tokens");
        if (context.contains("previous_request_context_usage"))
            config.previous_request_context_usage =
                required_uint64(context, "previous_request_context_usage");
        if (context.contains("previous_history_message_count"))
            config.previous_history_message_count =
                required_uint64(context, "previous_history_message_count");
        if (context.contains("previous_history_fingerprint"))
            config.previous_history_fingerprint = required_string(context, "previous_history_fingerprint");
        config.session_timeout_ms = required_int(runtime, "session_timeout_ms");
        config.workspace_path = required_string(runtime, "workspace_path");
        if (runtime.contains("host_loopback"))
        {
            if (!runtime.at("host_loopback").is_boolean())
                throw std::invalid_argument("runtime.host_loopback must be boolean");
            config.host_loopback = runtime.at("host_loopback").get<bool>();
        }
        if (runtime.contains("workspace_read_only"))
        {
            if (!runtime.at("workspace_read_only").is_boolean())
                throw std::invalid_argument("runtime.workspace_read_only must be boolean");
            config.workspace_read_only = runtime.at("workspace_read_only").get<bool>();
        }
        if (runtime.contains("filesystem_permissions"))
        {
            const auto& entries = runtime.at("filesystem_permissions");
            if (!entries.is_array())
                throw std::invalid_argument("runtime.filesystem_permissions must be an array");
            for (const auto& entry : entries)
            {
                if (!entry.is_object() || entry.size() != 2 || !entry.contains("path") ||
                    !entry.contains("access"))
                    throw std::invalid_argument(
                        "Each runtime.filesystem_permissions entry needs path and access only");
                const auto path_text = required_string(entry, "path");
                auto path = std::filesystem::u8path(path_text);
                if (!path.is_absolute() || path_text.find('\0') != std::string::npos)
                    throw std::invalid_argument("runtime.filesystem_permissions.path must be absolute");
                const auto access = required_string(entry, "access");
                account_sandbox::filesystem_access mode;
                if (access == "read_only")
                    mode = account_sandbox::filesystem_access::read_only;
                else if (access == "read_write")
                    mode = account_sandbox::filesystem_access::read_write;
                else
                    throw std::invalid_argument("Unknown runtime.filesystem_permissions.access");
                config.filesystem_permissions.push_back({std::move(path), mode});
            }
        }
        const auto network = required_string(runtime, "network_access");
        if (network == "none")
            config.network = account_sandbox::network_access::none;
        else if (network == "internet_client")
            config.network = account_sandbox::network_access::internet_client;
        else
            throw sessions_v2::ErrorException(
                sessions_v2::Error{"sessions_v2",
                                   "parse_session_config",
                                   "configuration_error",
                                   "Unknown runtime network access",
                                   {{{"field", "runtime.network_access"}, {"value", network}}},
                                   {}});
        for (const auto& field : runtime.items())
            if (field.key() != "workspace_path" && field.key() != "runtime_path" &&
                field.key() != "session_timeout_ms" && field.key() != "network_access" &&
                field.key() != "workspace_read_only" && field.key() != "host_loopback" &&
                field.key() != "filesystem_permissions")
                throw sessions_v2::ErrorException(sessions_v2::Error{"sessions_v2",
                                                                     "parse_session_config",
                                                                     "configuration_error",
                                                                     "Unsupported runtime permission field",
                                                                     {{{"field", field.key()}}},
                                                                     {}});
        config.runtime_path = required_string(runtime, "runtime_path");
        return config;
    }
}
} // namespace sessions_v2_runtime
