#include "registry.h"
#include <native/error.shared_leaf.h>
#include <toml++/toml.hpp>
#include <Windows.h>
#include <string_view>
#include <system_error>
#include <utility>

namespace tool_dispatcher::native
{
namespace
{
[[noreturn]] void reject_log_directory(std::string type, std::string message)
{
    throw ErrorException(Error{"tool_dispatcher", "terminal_storage", std::move(type),
                               std::move(message), {}, {}});
}

// Do not follow junctions, mount points or symlinks into an unrelated
// directory. Check all existing ancestors, not just the final component.
void require_plain_directory_path(const std::filesystem::path& path)
{
    namespace fs = std::filesystem;
    fs::path part = path.root_path();
    for (const auto& component : path.relative_path())
    {
        part /= component;
        const DWORD attributes = GetFileAttributesW(part.c_str());
        if (attributes == INVALID_FILE_ATTRIBUTES)
            reject_log_directory("configuration_error",
                "Chat Workspace storage path is missing or unreadable");
        if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
            reject_log_directory("permission_denied",
                "Chat Workspace storage path contains a symlink or reparse point");
        if ((attributes & FILE_ATTRIBUTE_DIRECTORY) == 0)
            reject_log_directory("configuration_error",
                "Chat Workspace storage root and conversation owner must be directories");
    }
}
}

std::filesystem::path resolve_terminal_owner_log_directory(
    const std::filesystem::path& runtime_path, const std::string& owner_id)
{
    namespace fs = std::filesystem;
    const auto ascii_letter_or_digit = [](char character)
    {
        return (character >= 'a' && character <= 'z') ||
               (character >= 'A' && character <= 'Z') ||
               (character >= '0' && character <= '9');
    };
    // Same trusted owner grammar as Session/Chat Workspace:
    // ^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$
    if (owner_id.empty() || owner_id.size() > 160 ||
        !ascii_letter_or_digit(owner_id.front()) ||
        owner_id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
            != std::string::npos)
        reject_log_directory("permission_denied", "Conversation owner ID is not a safe directory component");

    if (runtime_path.empty() || !runtime_path.is_absolute())
        reject_log_directory("configuration_error", "Trusted runtime path must be absolute");
    const auto config = runtime_path.parent_path() / "chat-workspace.toml";
    const DWORD config_attributes = GetFileAttributesW(config.c_str());
    if (config_attributes == INVALID_FILE_ATTRIBUTES ||
        (config_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
        reject_log_directory("configuration_error",
                             "Required configs/chat-workspace.toml is missing or invalid");
    if ((config_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
        reject_log_directory("permission_denied",
                             "Chat Workspace storage configuration cannot be a symlink");

    std::string raw_root;
    try
    {
        const auto settings = toml::parse_file(config.string());
        const auto storage = settings["storage"].as_table();
        if (!storage)
            reject_log_directory("configuration_error",
                                 "chat-workspace.toml must define [storage]");
        const auto value = (*storage)["workspace_db_directory"].value<std::string>();
        if (!value || value->empty())
            reject_log_directory("configuration_error",
                                 "[storage].workspace_db_directory must be a nonempty string");
        raw_root = *value;
    }
    catch (const toml::parse_error&)
    {
        reject_log_directory("configuration_error",
                             "Cannot parse required configs/chat-workspace.toml");
    }
    if (raw_root.find('\0') != std::string::npos)
        reject_log_directory("configuration_error",
                             "[storage].workspace_db_directory contains NUL");
    const auto root = fs::u8path(raw_root);
    if (!root.is_absolute())
        reject_log_directory("configuration_error",
                             "[storage].workspace_db_directory must be absolute");
    for (const auto& part : root.relative_path())
        if (part == "." || part == "..")
            reject_log_directory("configuration_error",
                                 "[storage].workspace_db_directory cannot contain traversal components");

    require_plain_directory_path(root);
    const auto owner = root / fs::u8path(owner_id);
    require_plain_directory_path(owner);
    std::error_code error;
    const auto canonical_root = fs::canonical(root, error);
    if (error)
        reject_log_directory("configuration_error",
                             "Cannot canonicalize Chat Workspace storage root");
    const auto canonical_owner = fs::canonical(owner, error);
    if (error || canonical_owner.parent_path() != canonical_root ||
        canonical_owner.filename() != fs::u8path(owner_id))
        reject_log_directory("permission_denied",
                             "Terminal logs must reside in the selected Chat Workspace conversation directory");
    return canonical_owner;
}

// The owning registry's resolved Chat Workspace directory is immutable and
// copied at construction; equality has no terminal launch side effects.
bool TerminalRegistry::owns_log_directory(const std::filesystem::path& value) const
{
    return owner_log_directory_ == value;
}
} // namespace tool_dispatcher::native
