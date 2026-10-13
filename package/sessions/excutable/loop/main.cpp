#include <session>
#include <error/error.h>
#include "util/terminal_event_ui.h"

#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <string_view>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#endif

namespace
{
    nlohmann::json load_json_file(
        const std::filesystem::path& path,
        const char* label)
    {
        std::ifstream file(path);
        if (!file)
        {
            throw std::runtime_error(
                std::string("cannot open ") + label + " file: " +
                path.string());
        }

        nlohmann::json result;
        file >> result;
        return result;
    }

    const nlohmann::json& required_field(
        const nlohmann::json& config,
        const char* key)
    {
        const auto found = config.find(key);
        if (found == config.end())
            throw std::invalid_argument(std::string("missing config field: ") + key);
        return *found;
    }

    std::string required_string(
        const nlohmann::json& config,
        const char* key)
    {
        const nlohmann::json& value = required_field(config, key);
        if (!value.is_string() || value.get_ref<const std::string&>().empty())
            throw std::invalid_argument(std::string(key) + " must be a non-empty string");
        return value.get<std::string>();
    }

    std::uint64_t required_uint64(
        const nlohmann::json& config,
        const char* key)
    {
        const nlohmann::json& value = required_field(config, key);
        if (!value.is_number_unsigned())
            throw std::invalid_argument(std::string(key) + " must be an unsigned integer");
        return value.get<std::uint64_t>();
    }

    int optional_int(
        const nlohmann::json& config,
        const char* key,
        int fallback)
    {
        const auto found = config.find(key);
        if (found == config.end())
            return fallback;
        if (!found->is_number_integer())
            throw std::invalid_argument(std::string(key) + " must be an integer");
        return found->get<int>();
    }

    sandbox::registry_mode optional_registry_mode(const nlohmann::json& config, const char* key)
    {
        const auto found = config.find(key);
        if (found == config.end()) return sandbox::registry_mode::reconcile;
        if (!found->is_string())
            throw std::invalid_argument(std::string(key) + " must be refresh or reconcile");
        const auto& mode = found->get_ref<const std::string&>();
        if (mode == "refresh") return sandbox::registry_mode::refresh;
        if (mode == "reconcile") return sandbox::registry_mode::reconcile;
        throw std::invalid_argument(std::string(key) + " must be refresh or reconcile");
    }

    std::string load_text_file(const std::filesystem::path& path)
    {
        std::ifstream file(path, std::ios::binary);
        if (!file)
        {
            throw std::runtime_error(
                "cannot open text file: " + path.string());
        }

        return std::string(
            std::istreambuf_iterator<char>(file),
            std::istreambuf_iterator<char>());
    }

    nlohmann::json json_value_or_file(
        const nlohmann::json& value,
        const char* label)
    {
        if (!value.is_string())
            return value;

        const std::filesystem::path path =
            value.get_ref<const std::string&>();
        return load_json_file(path, label);
    }

    bool required_bool(const nlohmann::json& config, const char* key)
    {
        const auto& value = required_field(config, key);
        if (!value.is_boolean())
            throw std::invalid_argument(std::string(key) + " must be a boolean");
        return value.get<bool>();
    }

    sandbox::filesystem_access required_filesystem_access(
        const nlohmann::json& config, const char* key)
    {
        const auto value = required_string(config, key);
        if (value == "none") return sandbox::filesystem_access::none;
        if (value == "read_only") return sandbox::filesystem_access::read_only;
        if (value == "read_write") return sandbox::filesystem_access::read_write;
        throw std::invalid_argument(std::string(key) + " must be none, read_only or read_write");
    }

    sandbox::network_access required_network_access(
        const nlohmann::json& config, const char* key)
    {
        const auto value = required_string(config, key);
        if (value == "none") return sandbox::network_access::none;
        if (value == "internet_client") return sandbox::network_access::internet_client;
        throw std::invalid_argument(std::string(key) + " must be none or internet_client");
    }
    std::filesystem::path load_workspace_path(const std::string& value)
    {
        const std::filesystem::path path(value);
        std::error_code error;
        if (!std::filesystem::is_directory(path, error))
        {
            if (error)
            {
                throw std::filesystem::filesystem_error(
                    "cannot inspect workspace",
                    path,
                    error);
            }

            throw std::filesystem::filesystem_error(
                "workspace is not a directory",
                path,
                std::make_error_code(std::errc::not_a_directory));
        }

        const std::filesystem::path canonical =
            std::filesystem::canonical(path, error);
        if (error)
        {
            throw std::filesystem::filesystem_error(
                "cannot canonicalize workspace",
                path,
                error);
        }
        return canonical;
    }

    void print_usage(const char* executable)
    {
        std::cerr
            << "usage:\n"
            << "  " << executable
            << " <config.json>\n";
    }
}

int main(int argc, char** argv)
{
#if defined(_WIN32)
    SetConsoleOutputCP(CP_UTF8);
#endif

    if (argc != 2)
    {
        print_usage(argv[0]);
        return 2;
    }

    try
    {
        const nlohmann::json input =
            load_json_file(argv[1], "session config");
        if (!input.is_object())
            throw std::invalid_argument("session config root must be an object");

        std::string credential_signature = required_string(
            input,
            "credential_signature");
        auto provider_result =
            sessions::transport_from_name(required_string(input, "provider"));
        if (provider_result.error)
        {
            throw sessions::ErrorException(sessions::detail::convert_error<sessions::Error>(
                std::move(*provider_result.error)));
        }
        const sessions::TransportProvider selected_provider = *provider_result.value;
        std::string endpoint = required_string(input, "endpoint");
        std::string model_id = required_string(input, "model_id");
        const std::uint64_t context_limit =
            required_uint64(input, "context_limit");
        const std::uint64_t compact_threshold =
            required_uint64(input, "compact_threshold");

        nlohmann::json history = nlohmann::json::array();
        if (const auto found = input.find("history"); found != input.end())
            history = json_value_or_file(*found, "history");

        nlohmann::json session_current = json_value_or_file(
            required_field(input, "session_current"),
            "session_current");
        nlohmann::json tool_definitions = json_value_or_file(
            required_field(input, "tool_definitions"),
            "tool_definitions");

        const std::filesystem::path workspace_path =
            load_workspace_path(required_string(input, "workspace_path"));
        const std::filesystem::path settings_path =
            required_string(input, "settings_path");

        std::string compaction_prompt = load_text_file(
            required_string(input, "compaction_prompt_path"));
        const auto filesystem_access = required_filesystem_access(input, "filesystem_access");
        const auto network_access = required_network_access(input, "network_access");
        const bool apply = required_bool(input, "apply");
        const auto workspace_registry_mode =
            optional_registry_mode(input, "workspace_registry_mode");
        const int tool_result_timeout_ms =
            optional_int(input, "tool_result_timeout_ms", -1);
        const int session_timeout_ms =
            optional_int(input, "session_timeout_ms", -1);

        sessions_loop::util::TerminalEventUi terminal(selected_provider);

        sessions::SessionConfig config;
        config.credential_signature = std::move(credential_signature);
        config.history = std::move(history);
        config.session_current = std::move(session_current);
        config.tool_definitions = std::move(tool_definitions);
        config.provider = selected_provider;
        config.endpoint = std::move(endpoint);
        config.model_id = model_id;
        config.context_limit = context_limit;
        config.compact_threshold = compact_threshold;
        config.tool_result_timeout_ms = tool_result_timeout_ms;
        config.session_timeout_ms = session_timeout_ms;
        config.compaction_prompt = std::move(compaction_prompt);
        config.workspace_path = workspace_path;
        config.settings_path = settings_path;
        config.filesystem_access = filesystem_access;
        config.network_access = network_access;
        config.apply = apply;
        config.workspace_registry_mode = workspace_registry_mode;
        (void)sessions::loop(std::move(config));

        terminal.stop();
        return 0;
    }
    catch (const sessions::ErrorException& error)
    {
        std::cerr << nlohmann::json(error.error()).dump(2) << '\n';
        return 1;
    }
    catch (const std::exception& error)
    {
        std::cerr << "loop error: " << error.what() << '\n';
        return 1;
    }
}
