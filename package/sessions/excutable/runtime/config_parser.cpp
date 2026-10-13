#include "config_parser.h"
#include <error/error.h>

#include <sandbox>

#include <cstdint>
#include <algorithm>
#include <cctype>
#include <filesystem>
#include <fstream>
#include <limits>
#include <iterator>
#include <stdexcept>
#include <string>
#include <utility>

namespace sessions_runtime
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
            sessions::TransportProvider transport;
            json request_options = json::object();
            json request_protocol = json::object();
        };

        json read_rule(const std::filesystem::path& file_path)
        {
            std::ifstream file(file_path, std::ios::binary);
            if (!file)
                throw std::invalid_argument("Cannot open protocol rule: " + file_path.string());
            const std::string source((std::istreambuf_iterator<char>(file)),
                                     std::istreambuf_iterator<char>());
            if (file.bad())
                throw std::invalid_argument("Cannot read protocol rule: " + file_path.string());
            auto parsed = json::parse(source);
            if (!parsed.is_object())
                throw std::invalid_argument("Protocol rule must be a JSON object: " + file_path.string());
            return parsed;
        }

        SelectedProtocol resolve_protocol(const json& config, const json& model)
        {
            const auto path = std::filesystem::u8path(
                required_string(required_field(config, "protocol"), "registry_path", false));
            std::ifstream file(path, std::ios::binary);
            if (!file)
                throw std::invalid_argument("protocol.registry_path cannot be opened: " + path.string());
            const std::string source((std::istreambuf_iterator<char>(file)),
                                      std::istreambuf_iterator<char>());
            if (file.bad())
                throw std::invalid_argument("protocol.registry_path cannot be read: " + path.string());
            const auto registry = json::parse(source);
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
            auto parsed = sessions::transport_from_name(required_string(protocol, "transport_provider", false));
            if (parsed.error)
                throw sessions::ErrorException(sessions::detail::convert_error<sessions::Error>(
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

        sandbox::registry_mode required_registry_mode(
            const nlohmann::json& object, const char* key)
        {
            const auto& value = required_field(object, key);
            if (!value.is_string())
                throw std::invalid_argument(std::string(key) + " must be refresh or reconcile");
            const auto& mode = value.get_ref<const std::string&>();
            if (mode == "refresh") return sandbox::registry_mode::refresh;
            if (mode == "reconcile") return sandbox::registry_mode::reconcile;
            throw std::invalid_argument(std::string(key) + " must be refresh or reconcile");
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

        bool required_bool(const nlohmann::json& object, const char* key)
        {
            const auto& value = required_field(object, key);
            if (!value.is_boolean())
                throw std::invalid_argument(std::string(key) + " must be a boolean");
            return value.get<bool>();
        }

        sandbox::filesystem_access required_filesystem_access(
            const nlohmann::json& object, const char* key)
        {
            const auto value = required_string(object, key);
            if (value == "none") return sandbox::filesystem_access::none;
            if (value == "read_only") return sandbox::filesystem_access::read_only;
            if (value == "read_write") return sandbox::filesystem_access::read_write;
            throw std::invalid_argument(std::string(key) + " must be none, read_only or read_write");
        }

        sandbox::network_access required_network_access(
            const nlohmann::json& object, const char* key)
        {
            const auto value = required_string(object, key);
            if (value == "none") return sandbox::network_access::none;
            if (value == "internet_client") return sandbox::network_access::internet_client;
            throw std::invalid_argument(std::string(key) + " must be none or internet_client");
        }
    }

    sessions::SessionConfig parse_session_config(
        nlohmann::json&& input)
    {
        sessions::SessionConfig config;
        if (input.contains("model"))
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
            config.history = required_array(conversation, "history");
            config.session_current = required_field(conversation, "current");
            config.compaction_prompt = required_string(conversation, "compaction_prompt", true);
            if (conversation.contains("context_prompt"))
                config.context_prompt = required_string(conversation, "context_prompt", true);
            config.tool_definitions = required_array(tools, "definitions");
            config.tool_result_timeout_ms = required_int(tools, "result_timeout_ms");
            config.context_limit = required_uint64(context, "limit_tokens");
            config.compact_threshold = required_uint64(context, "compact_threshold_tokens");
            config.session_timeout_ms = required_int(runtime, "session_timeout_ms");
            config.workspace_path = required_string(runtime, "workspace_path");
            config.settings_path = required_string(runtime, "settings_path");
            config.filesystem_access = required_filesystem_access(runtime, "filesystem_access");
            config.network_access = required_network_access(runtime, "network_access");
            config.apply = required_bool(runtime, "apply");
            if (runtime.contains("traverse_ancestors"))
                config.traverse_ancestors = required_bool(runtime, "traverse_ancestors");
            config.workspace_registry_mode = required_registry_mode(runtime, "workspace_registry_mode");
            return config;
        }
        config.credential_signature = required_string(input, "credential_signature");
        config.history = required_array(input, "history");
        config.session_current = required_field(input, "session_current");
        config.tool_definitions = required_array(input, "tool_definitions");
        auto selected_provider = sessions::transport_from_name(
            required_string(input, "provider"));
        if (selected_provider.error)
        {
            throw sessions::ErrorException(sessions::detail::convert_error<sessions::Error>(
                std::move(*selected_provider.error)));
        }
        config.provider = *selected_provider.value;
        config.endpoint = required_string(input, "endpoint");
        config.model_id = required_string(input, "model_id");
        config.context_limit = required_uint64(input, "context_limit");
        config.compact_threshold = required_uint64(
            input,
            "compact_threshold");
        config.tool_result_timeout_ms = required_int(
            input,
            "tool_result_timeout_ms");
        config.session_timeout_ms = required_int(
            input,
            "session_timeout_ms");
        config.compaction_prompt = required_string(
            input,
            "compaction_prompt",
            true);
        if (input.contains("context_prompt"))
            config.context_prompt = required_string(input, "context_prompt", true);
        config.workspace_path = required_string(input, "workspace_path");
        config.settings_path = required_string(
            input,
            "settings_path");
        config.filesystem_access = required_filesystem_access(input, "filesystem_access");
        config.network_access = required_network_access(input, "network_access");
        config.apply = required_bool(input, "apply");
        if (input.contains("traverse_ancestors"))
            config.traverse_ancestors = required_bool(input, "traverse_ancestors");
        config.workspace_registry_mode = required_registry_mode(
            input,
            "workspace_registry_mode");
        return config;
    }
}
