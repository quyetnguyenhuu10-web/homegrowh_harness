#include "config_parser.h"
#include <error/error.h>

#include <sandbox>

#include <cstdint>
#include <filesystem>
#include <limits>
#include <stdexcept>
#include <string>
#include <utility>

namespace sessions_runtime
{
    namespace
    {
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
        config.credential_signature = required_string(input, "credential_signature");
        config.history = required_array(input, "history");
        config.session_current = required_field(input, "session_current");
        config.tool_definitions = required_array(input, "tool_definitions");
        auto selected_provider = provider::provider_from_name(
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
        config.workspace_path = required_string(input, "workspace_path");
        config.settings_path = required_string(
            input,
            "settings_path");
        config.filesystem_access = required_filesystem_access(input, "filesystem_access");
        config.network_access = required_network_access(input, "network_access");
        config.apply = required_bool(input, "apply");
        config.workspace_registry_mode = required_registry_mode(
            input,
            "workspace_registry_mode");
        return config;
    }
}
