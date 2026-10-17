#include <tool/tool_groups.h>
#include <context/context.h>

#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    using nlohmann::json;
    void require(bool value, const char* message)
    {
        if (!value) throw std::runtime_error(message);
    }
    json load(const char* path)
    {
        std::ifstream input(path);
        if (!input) throw std::runtime_error("Could not open test schema");
        return json::parse(input);
    }
    json call(const char* name, const char* args)
    {
        return { {"id", "group-call"}, {"type", "function"},
            {"function", {{"name", name}, {"arguments", args}}} };
    }
    bool has(const json& definitions, const std::string& name)
    {
        for (const auto& item : definitions)
            if (item.at("function").at("name") == name) return true;
        return false;
    }
}

int main()
{
    try
    {
        const auto base = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        const json groups = {
            {"standard", load(HH_STANDARD_TOOL_SCHEMA)},
            {"computer_use", load(HH_COMPUTER_TOOL_SCHEMA)}
        };
        sessions_v2::detail::validate_tool_groups(base, groups);
        require(base.size() == 2 && has(base, "LoadTool") && has(base, "UnloadTool"),
            "Only management tools may be available initially");
        require(!has(base, "read") && !has(base, "ComputerScanWindows"),
            "Normal tools were exposed before loading");
        std::set<std::string> active;
        auto initial_tokens = sessions_v2::detail::fixed_context_estimate(base, "guide");
        auto loaded = sessions_v2::detail::prepare_group_change(
            call("LoadTool", R"({"group":"standard"})"), base, groups, active);
        require(loaded && loaded.value->status == "loaded"
            && loaded.value->changed && has(loaded.value->definitions, "read"),
            "Standard group was not loaded");
        require(sessions_v2::detail::fixed_context_estimate(loaded.value->definitions, "guide")
            > initial_tokens, "Loading did not increase schema token estimate");
        active = loaded.value->enabled;
        auto duplicate = sessions_v2::detail::prepare_group_change(
            call("LoadTool", R"({"group":"standard"})"), base, groups, active);
        require(duplicate && duplicate.value->status == "already_loaded"
            && !duplicate.value->changed, "Duplicate load must be idempotent");
        auto computer = sessions_v2::detail::prepare_group_change(
            call("LoadTool", R"({"group":"computer_use"})"), base, groups, active);
        require(computer && has(computer.value->definitions, "ComputerScanWindows")
            && has(computer.value->definitions, "read"), "V2 and standard groups must coexist");
        auto unloaded = sessions_v2::detail::prepare_group_change(
            call("UnloadTool", R"({"group":"standard"})"), base, groups, computer.value->enabled);
        require(unloaded && unloaded.value->status == "unloaded"
            && !has(unloaded.value->definitions, "read")
            && has(unloaded.value->definitions, "ComputerScanWindows"),
            "Unload must preserve the other loaded group");
        auto final = sessions_v2::detail::prepare_group_change(
            call("UnloadTool", R"({"group":"computer_use"})"), base, groups, unloaded.value->enabled);
        require(final && final.value->definitions == base && final.value->enabled.empty(),
            "Unload must restore exactly the bootstrap tools");
        require(sessions_v2::detail::fixed_context_estimate(final.value->definitions, "guide")
            == initial_tokens, "Unloading did not restore original schema token estimate");
        require(!sessions_v2::detail::prepare_group_change(
            call("LoadTool", R"({"group":"invalid"})"), base, groups, active),
            "Unknown group must fail");
        require(!sessions_v2::detail::prepare_group_change(
            call("UnloadTool", R"({"group":"standard","other":true})"), base, groups, active),
            "Undeclared parameters must fail");
        require(!sessions_v2::detail::prepare_group_change(
            call("LoadTool", R"({"group":"standard"})"), json::array(), groups, active),
            "Unadvertised tool-group manager must not execute");
        std::cout << "Tool-group load/unload, token estimates and invalid arguments PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
