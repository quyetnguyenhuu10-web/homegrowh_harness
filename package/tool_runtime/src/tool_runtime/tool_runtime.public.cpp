#include "runtime/runtime.h"
#include "runtime/tool_rule.h"
#include "error/error.shared_leaf.h"

#include <cerrno>
#include <iostream>
#include <string>

namespace
{
    class StreamFailure final : public std::exception
    {
    public:
        explicit StreamFailure(tool_runtime::Error&& error) : error_(std::move(error)) {}
        const char* what() const noexcept override { return error_.message.c_str(); }
        const tool_runtime::Error& error() const noexcept { return error_; }
    private:
        tool_runtime::Error error_;
    };

    bool read_line(std::string& line)
    {
        errno = 0;
        if (std::getline(std::cin, line)) return true;
        const int code = errno;
        if (std::cin.eof() && !std::cin.bad()) return false;
        auto details = nlohmann::json{{"api", "std::getline"}, {"rdstate", std::cin.rdstate()}};
        throw StreamFailure(code != 0
            ? tool_runtime::detail::make_system_error("read_input", "std::getline",
                {code, std::generic_category()}, std::move(details))
            : tool_runtime::detail::make_error("read_input", "io_error", "Input stream failed", std::move(details)));
    }

    void write_packet(const nlohmann::json& packet, bool newline)
    {
        auto output = packet.dump();
        if (newline) output.push_back('\n');
        errno = 0;
        std::cout.write(output.data(), static_cast<std::streamsize>(output.size()));
        std::cout.flush();
        const int code = errno;
        if (!std::cout)
            throw StreamFailure(code != 0
                ? tool_runtime::detail::make_system_error("write_output", "std::cout.write",
                    {code, std::generic_category()}, {{"rdstate", std::cout.rdstate()}})
                : tool_runtime::detail::make_error("write_output", "io_error", "Output stream failed",
                    {{"api", "std::cout.write"}, {"rdstate", std::cout.rdstate()}}));
    }

    tool_runtime::execution_result execute_invalid_json(std::string_view raw)
    {
        using namespace tool_runtime::detail;
        auto parsed = parse_json(raw, "parse_input", {{"api", "nlohmann::json::parse"}});
        if (parsed.error)
            return execute_error(nlohmann::json::object(), std::move(*parsed.error));

        if (!parsed.value->is_object())
        {
            return execute_error(nlohmann::json::object(), make_error(
                "parse_input", "validation_error", "Tool runtime input must be an object",
                {{"input", *parsed.value}}));
        }

        const auto tool_call = parsed.value->find("tool_call");
        const auto settings_path = parsed.value->find("settings_path");
        const auto tool_definitions = parsed.value->find("tool_definitions");
        if (tool_call == parsed.value->end())
        {
            return execute_error(nlohmann::json::object(), make_error(
                "parse_input", "validation_error", "tool_call is required",
                {{"path", "tool_call"}, {"input", *parsed.value}}));
        }
        if (settings_path == parsed.value->end() || !settings_path->is_string()
            || settings_path->get_ref<const std::string&>().empty())
        {
            return execute_error(*tool_call, make_error(
                "parse_input", "validation_error", "settings_path must be a non-empty string",
                {{"path", "settings_path"}, {"input", *parsed.value}}));
        }
        if (tool_definitions == parsed.value->end())
        {
            return execute_error(*tool_call, make_error(
                "parse_input", "validation_error", "tool_definitions is required",
                {{"path", "tool_definitions"}, {"input", *parsed.value}}));
        }
        nlohmann::json input = *tool_call;
        const auto rule_path = parsed.value->find("tool_use_rule_path");
        const auto rule_endpoint = parsed.value->find("tool_use_endpoint");
        if (rule_path != parsed.value->end() || rule_endpoint != parsed.value->end())
        {
            if (rule_path == parsed.value->end() || !rule_path->is_string()
                || rule_path->get_ref<const std::string&>().empty()
                || rule_endpoint == parsed.value->end() || !rule_endpoint->is_string()
                || rule_endpoint->get_ref<const std::string&>().empty())
                return execute_error(input, make_error(
                    "parse_input", "validation_error",
                    "tool_use_rule_path and tool_use_endpoint must both be nonempty strings"));
            std::optional<std::size_t> index;
            const auto tool_index = parsed.value->find("tool_index");
            if (tool_index != parsed.value->end())
            {
                if (!tool_index->is_number_unsigned())
                    return execute_error(input, make_error(
                        "parse_input", "validation_error", "tool_index must be a nonnegative integer"));
                index = tool_index->get<std::size_t>();
            }
            auto rules = load_tool_rule(std::filesystem::u8path(rule_path->get<std::string>()));
            if (rules.error) return execute_error(input, std::move(*rules.error));
            auto extracted = extract_tool_call(input, *rules.value, rule_endpoint->get<std::string>(), index);
            if (extracted.error) return execute_error(input, std::move(*extracted.error));
            input = std::move(*extracted.value);
        }
        return execute_tool(
            input,
            std::filesystem::u8path(settings_path->get<std::string>()),
            *tool_definitions);
    }


    void stream_commands(const nlohmann::json& bootstrap)
    {
        if (bootstrap.value("version", nlohmann::json()) != 1
            || !bootstrap.contains("settings_path") || !bootstrap.at("settings_path").is_string()
            || bootstrap.at("settings_path").get_ref<const std::string&>().empty()
            || !bootstrap.contains("tool_definitions") || !bootstrap.at("tool_definitions").is_array())
            throw StreamFailure(tool_runtime::detail::make_error("stream_bootstrap", "protocol_error",
                "Invalid tool runtime stream bootstrap", {{"bootstrap", bootstrap}}));

        const auto settings = std::filesystem::u8path(bootstrap.at("settings_path").get<std::string>());
        const auto& definitions = bootstrap.at("tool_definitions");
        const bool with_rule = bootstrap.contains("tool_use_rule_path")
            || bootstrap.contains("tool_use_endpoint");
        nlohmann::json rules;
        std::string endpoint;
        if (with_rule)
        {
            if (!bootstrap.contains("tool_use_rule_path")
                || !bootstrap.at("tool_use_rule_path").is_string()
                || bootstrap.at("tool_use_rule_path").get_ref<const std::string&>().empty()
                || !bootstrap.contains("tool_use_endpoint")
                || !bootstrap.at("tool_use_endpoint").is_string()
                || bootstrap.at("tool_use_endpoint").get_ref<const std::string&>().empty())
                throw StreamFailure(tool_runtime::detail::make_error(
                    "stream_bootstrap", "validation_error",
                    "tool_use_rule_path and tool_use_endpoint must both be nonempty strings"));
            endpoint = bootstrap.at("tool_use_endpoint").get<std::string>();
            auto loaded = tool_runtime::detail::load_tool_rule(
                std::filesystem::u8path(bootstrap.at("tool_use_rule_path").get<std::string>()));
            if (loaded.error) throw StreamFailure(std::move(*loaded.error));
            rules = std::move(*loaded.value);
            if (!rules.contains(endpoint) || !rules.at(endpoint).is_object())
                throw StreamFailure(tool_runtime::detail::make_error(
                    "stream_bootstrap", "validation_error", "Selected endpoint rule is missing",
                    {{"endpoint", endpoint}}));
        }
        std::uint64_t last_id = 0;
        std::string line;
        while (read_line(line))
        {
            auto parsed = tool_runtime::detail::parse_json(line, "stream_command");
            if (parsed.error) throw StreamFailure(std::move(*parsed.error));
            const auto& command = *parsed.value;
            if (!command.is_object() || !command.contains("command_id")
                || !command.at("command_id").is_number_unsigned() || !command.contains("tool_call")
                || (command.size() != 2 && !(with_rule && command.size() == 3
                    && command.contains("tool_index") && command.at("tool_index").is_number_unsigned())))
                throw StreamFailure(tool_runtime::detail::make_error("stream_command", "protocol_error",
                    "Tool command requires command_id and tool_call", {{"command", command}}));
            const auto id = command.at("command_id").get<std::uint64_t>();
            if (id <= last_id)
                throw StreamFailure(tool_runtime::detail::make_error("stream_command", "protocol_error",
                    "Tool command id must increase monotonically", {{"command_id", id}, {"last_command_id", last_id}}));
            last_id = id;
            nlohmann::json input = command.at("tool_call");
            if (with_rule)
            {
                std::optional<std::size_t> index;
                if (command.contains("tool_index"))
                    index = command.at("tool_index").get<std::size_t>();
                auto extracted = tool_runtime::detail::extract_tool_call(input, rules, endpoint, index);
                if (extracted.error)
                {
                    auto result = tool_runtime::detail::execute_error(input, std::move(*extracted.error));
                    write_packet({{"command_id", id}, {"tool_call", std::move(result.tool_call)},
                        {"result", std::move(result.result)}}, true);
                    continue;
                }
                input = std::move(*extracted.value);
            }
            auto result = tool_runtime::detail::execute_tool(input, settings, definitions);
            write_packet({{"command_id", id}, {"tool_call", std::move(result.tool_call)},
                {"result", std::move(result.result)}}, true);
        }
    }
}

int main()
{
    try
    {
        std::string raw;
        (void)read_line(raw);
        const auto first = nlohmann::json::parse(raw, nullptr, false);
        if (first.is_object() && first.value("mode", nlohmann::json()) == "stream")
        {
            stream_commands(first);
            return 0;
        }
        // Preserve the one-shot protocol, including pretty-printed JSON.
        std::string line;
        while (read_line(line)) { raw.push_back('\n'); raw.append(line); }
        auto result = execute_invalid_json(raw);
        write_packet({{"tool_call", std::move(result.tool_call)}, {"result", std::move(result.result)}}, false);
        return 0;
    }
    catch (const StreamFailure& failure)
    {
        std::cerr << nlohmann::json{{"error", failure.error()}}.dump() << '\n';
    }
    catch (...)
    {
        std::cerr << nlohmann::json{{"error", tool_runtime::detail::current_exception_error("execute_input")}}.dump() << '\n';
    }
    return 1;
}

