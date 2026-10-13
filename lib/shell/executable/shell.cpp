#include <shell>
#include <exception>
#include <filesystem>
#include <iostream>
#include <iterator>
#include <string>
#include <string_view>

namespace
{
    using json = nlohmann::json;

    json bad_request(std::string message)
    {
        return {{"source", "Shell"}, {"operation", "parse_request"},
            {"type", "validation_error"}, {"message", std::move(message)},
            {"data", json::array()}, {"causes", json::array()}};
    }

    json invoke(const json& request)
    {
        if (!request.is_object() || request.value("version", 0) != 1
            || request.value("tool", "") != "Shell"
            || !request.contains("arguments") || !request.at("arguments").is_object())
            return {{"ok", false}, {"error", bad_request("Invalid Shell tool envelope")}};

        const auto& input = request.at("arguments");
        if (!input.contains("requests") || !input.at("requests").is_array()
            || input.at("requests").size() != 1)
            return {{"ok", false}, {"error", bad_request("Shell requires exactly one request")}};
        std::error_code error;
        const auto workspace = std::filesystem::current_path(error);
        if (error)
        {
            json failure{{"source", "Shell"}, {"operation", "current_workspace"},
                {"type", "system_error"}, {"message", error.message()},
                {"data", json::array({{{"code", error.value()}, {"category", error.category().name()}}})},
                {"causes", json::array()}};
            return {{"ok", false}, {"error", failure}};
        }
        auto result = shell::execute(input.at("requests").front(), workspace);
        return result.error
            ? json{{"ok", false}, {"error", std::move(*result.error)}}
            : std::move(*result.value);
    }
}

int main(int argc, char** argv)
{
    try
    {
        if (argc != 2 || std::string_view(argv[1]) != "--toolcall-stdin")
        {
            std::cerr << json(bad_request("Expected --toolcall-stdin")).dump() << '\n';
            return 2;
        }
        const std::string raw(std::istreambuf_iterator<char>(std::cin), {});
        const auto parsed = json::parse(raw, nullptr, false);
        const json response = parsed.is_discarded()
            ? json{{"ok", false}, {"error", bad_request("Invalid JSON input")}}
            : invoke(parsed);
        std::cout << response.dump() << '\n';
        return 0;
    }
    catch (const std::exception& exception)
    {
        const json error{{"source", "Shell"}, {"operation", "invoke"}, {"type", "exception"},
            {"message", exception.what()}, {"data", json::array()}, {"causes", json::array()}};
        std::cout << json{{"ok", false}, {"error", error}}.dump() << '\n';
        return 0;
    }
    catch (...)
    {
        const json error{{"source", "Shell"}, {"operation", "invoke"}, {"type", "exception"},
            {"message", "Unknown native Shell failure"}, {"data", json::array()},
            {"causes", json::array()}};
        std::cout << json{{"ok", false}, {"error", error}}.dump() << '\n';
        return 0;
    }
}
