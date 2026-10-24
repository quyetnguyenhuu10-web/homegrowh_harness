#include "terminal_arguments.h"
#include "../error/error.shared_leaf.h"
#include <cctype>
#include <string>
namespace tool_runtime::detail {
    bool is_terminal_tool(std::string_view name)
    {
        return name == "Terminal" || name == "TerminalRun" || name == "TerminalInput"
            || name == "TerminalManager" || name == "TerminalStatus" || name == "TerminalList"
            || name == "TerminalKill" || name == "TerminalClose";
    }

    Result<nlohmann::json> terminal_arguments(
        std::string_view name, const nlohmann::json& arguments)
    {
        if (!is_terminal_tool(name) || !arguments.is_object())
            return Result<nlohmann::json>::failure(make_error(
                "prepare_terminal_open", "validation_error", "Terminal arguments must be an object"));
        if (name == "Terminal")
            return Result<nlohmann::json>::success(nlohmann::json(arguments)); // Stored legacy calls.
        if (arguments.contains("action"))
            return Result<nlohmann::json>::failure(make_error(
                "prepare_terminal_open", "validation_error", "Terminal action is specified by the tool name"));
        const std::string_view action = name.substr(std::string_view("Terminal").size());
        std::string lowered(action);
        lowered[0] = static_cast<char>(std::tolower(static_cast<unsigned char>(lowered[0])));
        auto resolved = arguments;
        resolved["action"] = std::move(lowered);
        return Result<nlohmann::json>::success(std::move(resolved));
    }


}
