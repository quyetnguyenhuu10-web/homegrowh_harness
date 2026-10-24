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
        std::string url_host(std::string_view url)
        {
            const auto scheme = url.find("://");
            if (scheme == std::string_view::npos || (url.substr(0, scheme) != "https"
                && url.substr(0, scheme) != "http"))
                throw std::invalid_argument("model.url must be an http(s) URL");
            auto authority = url.substr(scheme + 3);
            authority = authority.substr(0, authority.find_first_of("/?#"));
            if (authority.empty() || authority.find('@') != std::string_view::npos)
                throw std::invalid_argument("model.url authority is invalid");
            const auto colon = authority.rfind(':');
            if (colon != std::string_view::npos)
                authority = authority.substr(0, colon);
            std::string result(authority);
            std::transform(result.begin(), result.end(), result.begin(),
                [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
            return result;
        }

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
                throw sessions_v2::ErrorException(sessions_v2::Error{"sessions_v2", "read_protocol", "io_error",
                    std::error_code(errno, std::generic_category()).message(),
                    {{{"api", "ifstream::open"}, {"code", errno}, {"category", "generic"},
                        {"path", file_path.string()}, {"state", static_cast<int>(file.rdstate())}}}, {}});
            const std::string source((std::istreambuf_iterator<char>(file)),
                                     std::istreambuf_iterator<char>());
            if (file.bad())
                throw sessions_v2::ErrorException(sessions_v2::Error{"sessions_v2", "read_protocol", "io_error",
                    std::error_code(errno, std::generic_category()).message(),
                    {{{"api", "ifstream::read"}, {"code", errno}, {"category", "generic"},
                        {"path", file_path.string()}, {"state", static_cast<int>(file.rdstate())}}}, {}});
            auto parsed = json::parse(source);
            if (!parsed.is_object())
                throw std::invalid_argument("Protocol rule must be a JSON object: " + file_path.string());
            return parsed;
        }

        SelectedProtocol resolve_protocol(const json& config, const json& model)
        {
            const auto path = std::filesystem::u8path(
                required_string(required_field(config, "protocol"), "registry_path", false));
            const auto registry = read_rule(path);
            if (!registry.is_object() || !registry.contains("routes")
                || !registry.at("routes").is_array() || !registry.contains("protocols")
                || !registry.at("protocols").is_object())
                throw std::invalid_argument("Invalid protocol registry");
            const auto url = required_string(model, "url", false);
            const auto host = url_host(url);
            const auto path_only = url.substr(0, url.find_first_of("?#"));
            std::string matched;
            for (const auto& route : registry.at("routes"))
            {
                if (!route.is_object() || !route.contains("protocol")
                    || !route.at("protocol").is_string())
                    throw std::invalid_argument("Invalid protocol URL route");
                bool accepts = false;
                if (route.contains("url"))
                    accepts = route.at("url").is_string() && route.at("url") == url;
                else if (route.contains("host") && route.contains("suffix"))
                {
                    const auto suffix = route.at("suffix").get<std::string>();
                    accepts = route.at("host").is_string() && route.at("host") == host
                        && !suffix.empty() && path_only.size() >= suffix.size()
                        && path_only.compare(path_only.size() - suffix.size(), suffix.size(), suffix) == 0;
                }
                if (accepts)
                {
                    if (!matched.empty())
                        throw std::invalid_argument("Ambiguous protocol route for model.url");
                    matched = route.at("protocol").get<std::string>();
                }
            }
            if (matched.empty() || !registry.at("protocols").contains(matched))
                throw std::invalid_argument("No protocol route for model.url: " + url);
            const auto& protocol = registry.at("protocols").at(matched);
            auto parsed = sessions_v2::transport_from_name(required_string(protocol, "transport_provider", false));
            if (parsed.error)
                throw sessions_v2::ErrorException(sessions_v2::detail::convert_error<sessions_v2::Error>(
                    std::move(*parsed.error)));
            SelectedProtocol result{*parsed.value, json::object()};
            if (!protocol.contains("request") || !protocol.at("request").is_object())
                throw std::invalid_argument("Selected protocol has no request schema");
            const auto& schema = protocol.at("request");
            const auto endpoint_key = required_string(schema, "endpoint", false);
            const auto root = path.parent_path();
            const auto history_path = root / std::filesystem::u8path(
                required_string(protocol, "history", false));
            const auto usage_path = root / std::filesystem::u8path(
                required_string(protocol, "usage", false));
            auto history_rules = read_rule(history_path.lexically_normal());
            auto usage_rules = read_rule(usage_path.lexically_normal());
            auto tool_result_rules = read_rule((root / std::filesystem::u8path(
                required_string(registry, "tool_results", false))).lexically_normal());
            if (!history_rules.contains(endpoint_key) || !usage_rules.contains(endpoint_key))
                throw std::invalid_argument("Selected protocol has no matching history/usage endpoint rules");
            result.request_protocol = {
                {"request", schema},
                {"history_rules", std::move(history_rules)},
                {"usage_rules", std::move(usage_rules)},
                {"tool_result_rules", std::move(tool_result_rules)}
            };
            if (model.contains("reasoning_effort") && !model.at("reasoning_effort").is_null())
            {
                const auto effort = required_string(model, "reasoning_effort", false);
                if (!protocol.contains("reasoning_effort"))
                    throw std::invalid_argument("Selected protocol does not support reasoning_effort");
                const auto& mapping = protocol.at("reasoning_effort");
                if (!mapping.is_object() || !mapping.contains("allowed")
                    || !mapping.at("allowed").is_array() || !mapping.contains("path")
                    || !mapping.at("path").is_array() || mapping.at("path").empty())
                    throw std::invalid_argument("Invalid reasoning_effort mapping");
                bool allowed = false;
                for (const auto& candidate : mapping.at("allowed"))
                    if (candidate.is_string() && candidate == effort) allowed = true;
                if (!allowed)
                    throw std::invalid_argument("reasoning_effort is unsupported for this protocol: " + effort);
                json* target = &result.request_options;
                for (std::size_t i = 0; i < mapping.at("path").size(); ++i)
                {
                    const auto& segment = mapping.at("path")[i];
                    if (!segment.is_string() || segment.get<std::string>().empty())
                        throw std::invalid_argument("reasoning_effort mapping has invalid path segment");
                    const auto key = segment.get<std::string>();
                    if (i + 1 == mapping.at("path").size()) (*target)[key] = effort;
                    else target = &(*target)[key];
                }
            }
            return result;
        }

        const nlohmann::json& required_field(
            const nlohmann::json& object,
            const char* key)
        {
            if (!object.is_object())
                throw std::invalid_argument("session config must be an object");

            const auto found = object.find(key);
            if (found == object.end())
            {
                throw std::invalid_argument(
                    std::string("missing session config field: ") + key);
            }
            return *found;
        }

        std::string required_string(
            const nlohmann::json& object,
            const char* key,
            bool allow_empty = false)
        {
            const nlohmann::json& value = required_field(object, key);
            if (!value.is_string())
            {
                throw std::invalid_argument(
                    std::string(key) + " must be a string");
            }

            std::string result = value.get<std::string>();
            if (!allow_empty && result.empty())
            {
                throw std::invalid_argument(
                    std::string(key) + " must not be empty");
            }
            return result;
        }

        std::uint64_t required_uint64(
            const nlohmann::json& object,
            const char* key)
        {
            const nlohmann::json& value = required_field(object, key);
            if (value.is_number_unsigned())
                return value.get<std::uint64_t>();

            if (value.is_number_integer())
            {
                const std::int64_t signed_value =
                    value.get<std::int64_t>();
                if (signed_value >= 0)
                    return static_cast<std::uint64_t>(signed_value);
            }

            throw std::invalid_argument(
                std::string(key) + " must be an unsigned integer");
        }

        int required_int(
            const nlohmann::json& object,
            const char* key)
        {
            const nlohmann::json& value = required_field(object, key);
            if (!value.is_number_integer())
            {
                throw std::invalid_argument(
                    std::string(key) + " must be an integer");
            }

            const std::int64_t result = value.get<std::int64_t>();
            if (
                result < (std::numeric_limits<int>::min)() ||
                result > (std::numeric_limits<int>::max)())
            {
                throw std::out_of_range(
                    std::string(key) + " does not fit int");
            }
            return static_cast<int>(result);
        }

        nlohmann::json required_array(
            const nlohmann::json& object,
            const char* key)
        {
            const nlohmann::json& value = required_field(object, key);
            if (!value.is_array())
            {
                throw std::invalid_argument(
                    std::string(key) + " must be an array");
            }
            return value;
        }

    }

    sessions_v2::SessionConfig parse_session_config(
        nlohmann::json&& input)
    {
        sessions_v2::SessionConfig config;
        for (const auto& field : input.items())
            if (field.key() != "model" && field.key() != "conversation" && field.key() != "tools"
                && field.key() != "context" && field.key() != "runtime" && field.key() != "protocol")
                throw sessions_v2::ErrorException(sessions_v2::Error{"sessions_v2", "parse_session_config",
                    "configuration_error", "Unknown Session V2 config group", {{{"field", field.key()}}}, {}});
        if (!input.is_object() || !input.contains("model"))
            throw sessions_v2::ErrorException(sessions_v2::Error{"sessions_v2", "parse_session_config",
                "configuration_error", "Session V2 requires grouped model/conversation/tools/context/runtime config", {}, {}});
        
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
            if (model.contains("multimodal"))
            {
                const auto& modalities = model.at("multimodal");
                if (!modalities.is_array())
                    throw std::invalid_argument("model.multimodal must be an array");
                for (const auto& modality : modalities)
                {
                    if (!modality.is_string()
                        || (modality != "image" && modality != "video" && modality != "audio"))
                        throw std::invalid_argument("model.multimodal contains an unknown modality");
                    if (std::find(config.model_multimodal.begin(),
                            config.model_multimodal.end(), modality) != config.model_multimodal.end())
                        throw std::invalid_argument("model.multimodal must not contain duplicates");
                    config.model_multimodal.push_back(modality);
                }
            }
            config.history = required_array(conversation, "history");
            config.session_current = required_field(conversation, "current");
            config.compaction_prompt = required_string(conversation, "compaction_prompt", true);
            if (conversation.contains("context_prompt"))
                config.context_prompt = required_string(conversation, "context_prompt", true);
            if (conversation.contains("terminal_owner_id")) {
                config.terminal_owner_id = required_string(conversation, "terminal_owner_id");
                if (config.terminal_owner_id.size() > 160 ||
                    config.terminal_owner_id.find('\0') != std::string::npos ||
                    config.terminal_owner_id.find('\r') != std::string::npos ||
                    config.terminal_owner_id.find('\n') != std::string::npos)
                    throw std::invalid_argument("Invalid terminal_owner_id");
            }
            if (conversation.contains("conversation_db_path")) {
                config.conversation_db_path = std::filesystem::u8path(
                    required_string(conversation, "conversation_db_path"));
                if (!config.conversation_db_path.is_absolute())
                    throw std::invalid_argument("conversation_db_path must be absolute");
            }
            if (conversation.contains("conversation_id"))
                config.conversation_id = required_string(conversation, "conversation_id");
            if (conversation.contains("terminal_delta_endpoint"))
                config.terminal_delta_endpoint = required_string(conversation, "terminal_delta_endpoint");
            if (conversation.contains("terminal_delta_address"))
                config.terminal_delta_address = required_string(conversation, "terminal_delta_address");
            if (config.terminal_delta_endpoint.empty() != config.terminal_delta_address.empty()
                || (!config.terminal_delta_address.empty() &&
                    (config.conversation_id.empty() || config.conversation_id != config.terminal_owner_id
                     || config.terminal_delta_address.size() > 128)))
                throw std::invalid_argument("Invalid trusted terminal delta route or conversation identity");
            if (conversation.contains("mcp_endpoint")) config.mcp_endpoint = required_string(conversation, "mcp_endpoint");
            if (conversation.contains("mcp_address")) config.mcp_address = required_string(conversation, "mcp_address");
            config.tool_definitions = required_array(tools, "definitions");
            if (tools.contains("groups")) {
                if (!tools.at("groups").is_object())
                    throw std::invalid_argument("tools.groups must be an object");
                config.tool_groups = tools.at("groups");
            }
            config.tool_result_timeout_ms = required_int(tools, "result_timeout_ms");
            config.context_limit = required_uint64(context, "limit_tokens");
            config.compact_threshold = required_uint64(context, "compact_threshold_tokens");
            config.session_timeout_ms = required_int(runtime, "session_timeout_ms");
            config.workspace_path = required_string(runtime, "workspace_path");
            if (runtime.contains("host_loopback")) {
                if (!runtime.at("host_loopback").is_boolean())
                    throw std::invalid_argument("runtime.host_loopback must be boolean");
                config.host_loopback = runtime.at("host_loopback").get<bool>();
            }
            if (runtime.contains("workspace_read_only")) {
                if (!runtime.at("workspace_read_only").is_boolean())
                    throw std::invalid_argument("runtime.workspace_read_only must be boolean");
                config.workspace_read_only = runtime.at("workspace_read_only").get<bool>();
            }
            const auto network = required_string(runtime, "network_access");
            if (network == "none") config.network = account_sandbox::network_access::none;
            else if (network == "internet_client")
                config.network = account_sandbox::network_access::internet_client;
            else throw sessions_v2::ErrorException(sessions_v2::Error{"sessions_v2",
                "parse_session_config", "configuration_error",
                "Unknown runtime network access", {{{"field", "runtime.network_access"},
                    {"value", network}}}, {}});
            for (const auto& field : runtime.items())
                if (field.key() != "workspace_path" && field.key() != "runtime_path" && field.key() != "session_timeout_ms"
                    && field.key() != "network_access" && field.key() != "workspace_read_only"
                    && field.key() != "host_loopback")
                    throw sessions_v2::ErrorException(sessions_v2::Error{"sessions_v2", "parse_session_config",
                        "configuration_error", "Unsupported runtime permission field",
                        {{{"field", field.key()}}}, {}});
            config.runtime_path = required_string(runtime, "runtime_path");
            return config;
        }
    }
}
