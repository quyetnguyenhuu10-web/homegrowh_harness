#include <tool/tool_groups.h>
#include <tool/execute_batch.h>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
using nlohmann::json;
void require(bool value, const char* message)
{
    if (!value)
        throw std::runtime_error(message);
}
json load(const char* file)
{
    std::ifstream stream(file);
    if (!stream)
        throw std::runtime_error("Cannot open tool definition fixture");
    return json::parse(stream);
}
json call(std::string name, json args)
{
    if (name == "Execute" && args.is_object() && !args.contains("statusMessage"))
        args["statusMessage"] = "Đang kiểm tra định tuyến Execute";
    return {{"id", "provider-call"},
            {"type", "function"},
            {"function", {{"name", std::move(name)}, {"arguments", args.dump()}}}};
}
bool has(const json& definitions, const std::string& name)
{
    for (const auto& item : definitions)
        if (item.at("function").at("name") == name)
            return true;
    return false;
}
} // namespace
int main()
{
    try
    {
        const auto base = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        const json groups = {{"standard", load(HH_STANDARD_TOOL_SCHEMA)},
                             {"computer_use", load(HH_COMPUTER_TOOL_SCHEMA)},
                             {"extension", load(HH_EXTENSION_TOOL_SCHEMA)}};
        sessions_v2::detail::validate_tool_groups(base, groups);
        require(base.size() == 2 && has(base, "ToolCatalog") && has(base, "Execute"),
                "Provider must expose exactly ToolCatalog and Execute");
        const auto provider = sessions_v2::detail::provider_group_definitions(base, groups);
        require(provider == base && !has(provider, "read") && !has(provider, "LoadTool"),
                "Provider tool catalogue changed after grouping");
        std::set<std::string> enabled{"standard"};
        auto native = sessions_v2::detail::active_group_definitions(base, groups, enabled);
        require(has(native, "read") && has(native, "SessionPermissions") && !has(native, "ExtensionDeploy"),
                "Standard native tools must be available only through Execute");
        require(!sessions_v2::detail::prepare_group_change(call("ToolCatalog", {{"group", "extension"}}),
                                                           base, groups, enabled),
                "ToolCatalog must not activate native groups");
        require(!sessions_v2::detail::prepare_group_change(call("LoadTool", {{"group", "other"}}), base,
                                                           groups, enabled),
                "Unadvertised legacy group manager still runs");
        require(!sessions_v2::detail::prepare_group_change(call("UnloadTool", {{"group", "standard"}}), base,
                                                           groups, enabled),
                "Removed manager still runs");
        std::string why;
        const auto wrapper = call(
            "Execute",
            {{"calls", json::array({{{"id", "one"},
                                     {"tool", "read"},
                                     {"data", {{"reads", json::array({{{"filePath", "src/a.cpp"}}})}}}},
                                    {{"id", "two"},
                                     {"tool", "read"},
                                     {"data", {{"reads", json::array({{{"filePath", "src/b.cpp"}}})}}}}})}});
        const auto routed = sessions_v2::detail::resolve_execute(wrapper, groups, json::object(), why);
        require(routed && routed->size() == 2 && routed->at(0).id == "one" && routed->at(1).id == "two" &&
                    routed->at(0).call.at("function").at("arguments").dump().find("src/a.cpp") !=
                        std::string::npos,
                "Execute lost ordered child identity or original nested data");
        const auto missing_status = wrapper;
        auto without_status = json::parse(missing_status.at("function").at("arguments").get<std::string>());
        without_status.erase("statusMessage");
        require(!sessions_v2::detail::resolve_execute(
                    {{"id", "provider-call"}, {"function", {{"name", "Execute"}, {"arguments", without_status.dump()}}}},
                    groups, json::object(), why), "New Execute without statusMessage was accepted");
        for (const std::string& bad : {std::string{}, std::string{"  \n"}, std::string(501, 'x')})
        {
            auto invalid_status = json::parse(wrapper.at("function").at("arguments").get<std::string>());
            invalid_status["statusMessage"] = bad;
            require(!sessions_v2::detail::resolve_execute(
                        {{"id", "provider-call"}, {"function", {{"name", "Execute"}, {"arguments", invalid_status.dump()}}}},
                        groups, json::object(), why), "Invalid Execute statusMessage was accepted");
        }
        auto legacy_reason = json::parse(wrapper.at("function").at("arguments").get<std::string>());
        legacy_reason["reason"] = legacy_reason.at("statusMessage");
        legacy_reason.erase("statusMessage");
        require(!sessions_v2::detail::resolve_execute(
                    {{"id", "provider-call"}, {"function", {{"name", "Execute"}, {"arguments", legacy_reason.dump()}}}},
                    groups, json::object(), why), "New Execute accepted obsolete reason parameter");
        auto extra_arg = json::parse(wrapper.at("function").at("arguments").get<std::string>());
        extra_arg["untrusted"] = true;
        require(!sessions_v2::detail::resolve_execute(
                    {{"id", "provider-call"}, {"function", {{"name", "Execute"}, {"arguments", extra_arg.dump()}}}},
                    groups, json::object(), why), "Execute with an extra top-level argument was accepted");
        const auto invalid = call(
            "Execute", {{"calls", json::array({{{"id", "x"}, {"tool", "read"}, {"data", json::object()}},
                                               {{"id", "x"}, {"tool", "read"}, {"data", json::object()}}})}});
        require(!sessions_v2::detail::resolve_execute(invalid, groups, json::object(), why),
                "Execute duplicate child IDs were accepted");
        const auto direct_computer =
            call("Execute",
                 {{"calls",
                   json::array({{{"id", "x"}, {"tool", "ComputerScanWindows"}, {"data", json::object()}}})}});
        require(
            sessions_v2::detail::resolve_execute(direct_computer, groups, json::object(), why).has_value(),
            "Computer tool incorrectly requires ToolCatalog");
        const auto repo_list = call(
            "Execute",
            {{"calls",
              json::array({{{"id", "repo"}, {"tool", "SessionPermissions"}, {"data", json::object()}}})}});
        require(sessions_v2::detail::resolve_execute(repo_list, groups, json::object(), why).has_value(),
                "SessionPermissions must be routable by Execute without lookup");
        const auto nested_catalog = call(
            "Execute",
            {{"calls", json::array({{{"id", "x"}, {"tool", "ToolCatalog"}, {"data", json::object()}}})}});
        require(!sessions_v2::detail::resolve_execute(nested_catalog, groups, json::object(), why),
                "Execute must not nest ToolCatalog");
        std::cout << "Two fixed tools, lookup-only ToolCatalog, exact Execute data/IDs PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
