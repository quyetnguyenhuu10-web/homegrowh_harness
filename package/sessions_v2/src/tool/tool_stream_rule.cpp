#include "tool_stream_rule.h"

#include <error/error.shared_leaf.h>

#include <algorithm>
#include <cerrno>
#include <cctype>
#include <fstream>
#include <iterator>
#include <string>
#include <system_error>

namespace sessions_v2::detail
{
    namespace
    {
        [[noreturn]] void failure(
            std::string operation, std::string message, nlohmann::json data,
            std::string type = "protocol_error")
        {
            throw ErrorException(Error{
                "sessions_v2", std::move(operation), std::move(type), std::move(message),
                {std::move(data)}, {}});
        }

        nlohmann::json load_json(const std::filesystem::path& path)
        {
            errno = 0;
            std::ifstream input(path, std::ios::binary);
            if (!input)
            {
                const int saved_errno = errno;
                failure("load_tool_rules", "Cannot open tool rule file",
                    {{"path", path.string()}, {"errno", saved_errno},
                        {"category", "generic"}}, "io_error");
            }
            std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
            if (input.bad())
                failure("load_tool_rules", "Cannot read tool rule file",
                    {{"path", path.string()}, {"rdstate", input.rdstate()}}, "io_error");
            auto json = nlohmann::json::parse(text, nullptr, false);
            if (!json.is_object())
                failure("load_tool_rules", "Tool rule file must contain a JSON object",
                    {{"path", path.string()}});
            return json;
        }

        bool ends_with(std::string_view text, std::string_view ending)
        {
            return text.size() >= ending.size()
                && text.substr(text.size() - ending.size()) == ending;
        }

        std::string host_of(std::string_view url)
        {
            const auto scheme = url.find("://");
            if (scheme == std::string_view::npos)
                failure("resolve_tool_rules", "Endpoint must be an absolute URL",
                    {{"endpoint", url}});
            const auto start = scheme + 3;
            const auto end = url.find_first_of("/?#", start);
            std::string host(url.substr(start, end == std::string_view::npos ? end : end - start));
            const auto port = host.find(':');
            if (port != std::string::npos) host.resize(port);
            if (host.empty() || host.find('@') != std::string::npos)
                failure("resolve_tool_rules", "Invalid endpoint authority", {{"endpoint", url}});
            std::transform(host.begin(), host.end(), host.begin(), [](unsigned char c)
                { return static_cast<char>(std::tolower(c)); });
            return host;
        }
    }

    nlohmann::json rule_select(const nlohmann::json& input, const nlohmann::json& path)
    {
        if (!path.is_array() || path.empty())
            failure("parse_tool_stream", "Selector must be a nonempty array", {{"path", path}});
        const nlohmann::json* current = &input;
        for (const auto& segment : path)
        {
            if (segment.is_string())
            {
                if (!current->is_object()) return nullptr;
                const auto it = current->find(segment.get_ref<const std::string&>());
                if (it == current->end()) return nullptr;
                current = &*it;
            }
            else if (segment.is_number_unsigned()
                || (segment.is_number_integer() && segment.get<std::int64_t>() >= 0))
            {
                if (!current->is_array()) return nullptr;
                const auto index = segment.get<std::size_t>();
                if (index >= current->size()) return nullptr;
                current = &(*current)[index];
            }
            else
                failure("parse_tool_stream", "Invalid path segment", {{"segment", segment}});
        }
        return *current;
    }

    bool rule_matches(const nlohmann::json& input, const nlohmann::json& predicate)
    {
        if (!predicate.is_object() || !predicate.contains("path")
            || !predicate.contains("equals"))
            failure("parse_tool_stream", "Invalid event predicate", {{"predicate", predicate}});
        return rule_select(input, predicate.at("path")) == predicate.at("equals");
    }

    ToolStreamRule load_tool_stream_rule(
        std::string_view url, const std::filesystem::path& directory)
    {
        const auto routes = load_json(directory / "url_routes.json");
        if (!routes.contains("vendors") || !routes.at("vendors").is_array()
            || !routes.contains("endpoints") || !routes.at("endpoints").is_array())
            failure("resolve_tool_rules", "Invalid URL routing registry", {{"directory", directory.string()}});

        const auto host = host_of(url);
        std::string filename;
        for (const auto& route : routes.at("vendors"))
        {
            if (!route.is_object() || !route.value("host", nlohmann::json()).is_string()
                || !route.value("file", nlohmann::json()).is_string())
                failure("resolve_tool_rules", "Invalid vendor route", {{"route", route}});
            if (route.at("host") == host)
            {
                if (!filename.empty())
                    failure("resolve_tool_rules", "Ambiguous vendor route", {{"host", host}});
                filename = route.at("file").get<std::string>();
            }
        }
        if (filename.empty() || filename == "." || filename == ".."
            || filename.find_first_of("/\\:") != std::string::npos)
            failure("resolve_tool_rules", "Unsupported or invalid vendor URL",
                {{"host", host}, {"endpoint", url}});

        std::string key;
        std::string_view route_url = url.substr(0, url.find_first_of("?#"));
        for (const auto& route : routes.at("endpoints"))
        {
            if (!route.is_object() || !route.value("suffix", nlohmann::json()).is_string()
                || !route.value("key", nlohmann::json()).is_string())
                failure("resolve_tool_rules", "Invalid endpoint route", {{"route", route}});
            const auto suffix = route.at("suffix").get<std::string>();
            if (suffix.empty())
                failure("resolve_tool_rules", "Empty endpoint route suffix", {{"route", route}});
            if (ends_with(route_url, suffix))
            {
                if (!key.empty())
                    failure("resolve_tool_rules", "Ambiguous endpoint route", {{"endpoint", url}});
                key = route.at("key").get<std::string>();
            }
        }
        if (key.empty())
            failure("resolve_tool_rules", "Unsupported endpoint path", {{"endpoint", url}});

        const auto rules = load_json(directory / filename);
        if (!rules.contains(key) || !rules.at(key).is_object()
            || !rules.at(key).contains("stream") || !rules.at(key).at("stream").is_object())
            failure("load_tool_rules", "Selected endpoint has no stream rule",
                {{"file", filename}, {"endpoint", key}});
        auto stream = rules.at(key).at("stream");
        if (!stream.contains("mode") || !stream.at("mode").is_string())
            failure("load_tool_rules", "Tool stream rule has no mode", {{"file", filename}});
        return {key, std::move(stream)};
    }
}
