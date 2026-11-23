#include <native/tool/terminal/registry.h>
#include <native/error.shared_leaf.h>
#include <Windows.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
namespace fs = std::filesystem;
using tool_dispatcher::ErrorException;
using tool_dispatcher::native::resolve_terminal_owner_log_directory;

void require(bool valid, const char* message)
{
    if (!valid)
        throw std::runtime_error(message);
}

std::string utf8(const fs::path& path)
{
    const auto value = path.generic_u8string();
    return {value.begin(), value.end()};
}

void storage_config(const fs::path& config, std::string root)
{
    std::ofstream output(config, std::ios::binary | std::ios::trunc);
    require(bool(output), "Cannot open isolated Chat Workspace test config");
    output << "[storage]\nworkspace_db_directory = '" << root << "'\n";
    output.close();
    require(bool(output), "Cannot write isolated Chat Workspace test config");
}

void rejected(const fs::path& runtime, const std::string& owner, const std::string& type)
{
    try
    {
        (void)resolve_terminal_owner_log_directory(runtime, owner);
    }
    catch (const ErrorException& error)
    {
        require(error.error().type == type,
                "Terminal storage resolver returned an unexpected error type");
        return;
    }
    throw std::runtime_error("Terminal storage resolver accepted an invalid path or owner");
}
}

int main()
{
    const auto base = fs::temp_directory_path() /
        ("hh_terminal_storage_" + std::to_string(GetCurrentProcessId()) + "_" +
         std::to_string(GetTickCount64()));
    struct Cleanup final
    {
        fs::path path;
        ~Cleanup()
        {
            std::error_code error;
            fs::remove_all(path, error);
        }
    } cleanup{base};
    try
    {
        const auto configs = base / "configs";
        const auto root = base / "workspace-metadata";
        const auto owner = std::string("owner-safe_01");
        fs::create_directories(configs);
        fs::create_directories(root / owner);
        const auto runtime = configs / "runtimev2.toml";
        const auto config = configs / "chat-workspace.toml";
        {
            std::ofstream output(runtime);
            output << "version = 2\n";
        }
        storage_config(config, utf8(root));
        const auto selected = resolve_terminal_owner_log_directory(runtime, owner);
        require(selected == fs::canonical(root / owner), "Terminal log owner was not resolved canonically");
        require(selected.parent_path() == fs::canonical(root),
                "Terminal storage owner escaped the configured workspace DB root");
        require(selected / "terminal_logs" / "term-1" / "terminal.log" ==
                    fs::canonical(root / owner) / "terminal_logs" / "term-1" / "terminal.log",
                "Terminal log layout changed");

        rejected(runtime, "../owner-safe_01", "permission_denied");
        rejected(runtime, "owner-safe_01/other", "permission_denied");
        rejected(runtime, "_invalid-first", "permission_denied");
        rejected(runtime, "-invalid-first", "permission_denied");
        rejected(runtime, std::string(161, 'a'), "permission_denied");
        rejected(runtime, "", "permission_denied");
        rejected(runtime, "missing-owner", "configuration_error");

        storage_config(config, "relative/workspace");
        rejected(runtime, owner, "configuration_error");
        storage_config(config, utf8(base / "missing-root"));
        rejected(runtime, owner, "configuration_error");
        {
            std::ofstream output(config, std::ios::trunc);
            output << "[wrong]\nworkspace_db_directory = '" << utf8(root) << "'\n";
        }
        rejected(runtime, owner, "configuration_error");
        storage_config(config, utf8(root));

        // Each open registry pins its own log root. Reconfiguring storage to
        // another valid directory cannot be mistaken for the existing owner.
        const auto next_root = base / "new-workspace-metadata";
        fs::create_directories(next_root / owner);
        storage_config(config, utf8(next_root));
        const auto changed = resolve_terminal_owner_log_directory(runtime, owner);
        require(changed != selected, "Chat Workspace storage change went undetected");
        tool_dispatcher::native::RuntimeRequirements runtime_policy;
        tool_dispatcher::native::TerminalRegistry pinned(
            {}, {}, runtime_policy, 1000, {}, selected);
        require(pinned.owns_log_directory(selected) && !pinned.owns_log_directory(changed),
                "Active TerminalRegistry accepted a different Chat Workspace storage directory");
        storage_config(config, utf8(root));

        const auto junction = root / "owner-link";
        if (CreateSymbolicLinkW(junction.c_str(), (root / owner).c_str(),
                                SYMBOLIC_LINK_FLAG_DIRECTORY | 2u))
            rejected(runtime, "owner-link", "permission_denied");
        // Some Windows test machines disallow creating symlinks. The
        // production resolver still rejects FILE_ATTRIBUTE_REPARSE_POINT.

        fs::remove(config);
        rejected(runtime, owner, "configuration_error");
        std::cout << "TERMINAL_CHAT_WORKSPACE_STORAGE_CONFIG=PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "TERMINAL_CHAT_WORKSPACE_STORAGE_CONFIG_ERROR=" << error.what() << '\n';
        return 1;
    }
}
