#include "registered_directory.h"
#include "../../error/error.shared_leaf.h"
#include <cstdint>
#include <iomanip>
#include <sstream>
#include <string>
#include "../../access/permission.shared_leaf.h"
#include <fcntl.h>
#include <sys/stat.h>
#include <cerrno>
#include <utility>

// A registered directory owns both canonical identity and its pinned native FD.
// Identity helpers are private to this acquisition operation, not another leaf.
namespace sandbox::detail::filesystem::linux
{
inline constexpr std::string_view capability_signature = "HomegrowphHarness";
}

namespace sandbox::detail::filesystem::linux
{
namespace
{
std::uint64_t fnv1a_64(std::string_view input)
{
    std::uint64_t value = 14695981039346656037ull;
    for (const unsigned char byte : input)
    {
        value ^= byte;
        value *= 1099511628211ull;
    }
    return value;
}

std::wstring hex64(std::uint64_t value)
{
    std::wostringstream stream;
    stream << std::uppercase << std::hex << std::setw(16) << std::setfill(L'0') << value;
    return stream.str();
}
} // namespace

Result<std::filesystem::path> canonical_existing_path(const std::filesystem::path& input)
{
    if (input.empty())
    {
        return Result<std::filesystem::path>::failure(sandbox::detail::make_error(
            "canonical_existing_path", "invalid_argument", "sandbox registry path must not be empty"));
    }

    std::error_code error;
    auto canonical = std::filesystem::canonical(input, error);
    if (error)
    {
        return Result<std::filesystem::path>::failure(
            sandbox::detail::make_system_error("std::filesystem::canonical", error, input));
    }
    canonical = canonical.lexically_normal();
    return Result<std::filesystem::path>::success(std::move(canonical));
}

Result<std::string_view> permission_name(filesystem_access value)
{
    std::string_view name;
    switch (value)
    {
    case filesystem_access::read_only:
        name = "read_only";
        break;
    case filesystem_access::read_write:
        name = "read_write";
        break;
    default:
        return Result<std::string_view>::failure(
            sandbox::detail::make_error("permission_name", "invalid_argument", "unknown sandbox permission"));
    }
    return Result<std::string_view>::success(std::move(name));
}

Result<std::wstring> policy_identity(const std::filesystem::path& canonical_path, filesystem_access access)
{
    auto access_name = permission_name(access);
    if (access_name.error)
        return Result<std::wstring>::failure(std::move(*access_name.error));

    std::string material(capability_signature);
    material.push_back('\n');
    material += canonical_path.native();
    material.push_back('\n');
    material += access == filesystem_access::read_write ? "read_modify" : std::string(*access_name.value);

    std::wstring identity = L"HomegrowphHarnessFilesystem" + hex64(fnv1a_64(material));
    return Result<std::wstring>::success(std::move(identity));
}
} // namespace sandbox::detail::filesystem::linux

namespace sandbox::detail::filesystem::linux
{
namespace
{
bool inspect(const std::filesystem::path& path, struct stat& info, std::vector<registry_path_error>& errors)
{
    if (::lstat(path.c_str(), &info) != 0)
    {
        const int code = errno;
        errors.push_back(
            {path, sandbox::detail::make_system_error("lstat", {code, std::generic_category()}, path)});
        return false;
    }
    const bool link = S_ISLNK(info.st_mode);
    const bool hard_link = S_ISREG(info.st_mode) && info.st_nlink > 1;
    if (link || hard_link || (!S_ISREG(info.st_mode) && !S_ISDIR(info.st_mode)))
    {
        errors.push_back({path, sandbox::detail::make_error("inspect_filesystem_object", "unsupported_path",
                                                            "filesystem object is not supported",
                                                            {{"path", sandbox::detail::error_path_text(path)},
                                                             {"mode", info.st_mode},
                                                             {"links", info.st_nlink},
                                                             {"reason", link        ? "symbolic_link"
                                                                        : hard_link ? "hard_link"
                                                                                    : "object_type"}})});
        return false;
    }
    return true;
}

bool inspect_root(const std::filesystem::path& root, std::vector<registry_path_error>& errors)
{
    std::error_code code;
    const auto absolute = std::filesystem::absolute(root, code);
    if (code)
    {
        errors.push_back({root, sandbox::detail::make_system_error("std::filesystem::absolute", code, root)});
        return false;
    }
    auto current = absolute.root_path();
    struct stat info{};
    if (!inspect(current, info, errors))
        return false;
    for (const auto& component : absolute.relative_path())
    {
        if (component.empty())
            continue;
        current /= component;
        if (!inspect(current, info, errors))
            return false;
        if (!S_ISDIR(info.st_mode))
        {
            errors.push_back(
                {current, sandbox::detail::make_error("inspect_filesystem_object", "unsupported_path",
                                                      "sandbox filesystem permissions require a directory",
                                                      {{"path", sandbox::detail::error_path_text(current)},
                                                       {"reason", "not_directory"}})});
            return false;
        }
    }
    return true;
}

bool inspect_tree(const std::filesystem::path& root, std::vector<registry_path_error>& errors)
{
    const auto before = errors.size();
    if (!inspect_root(root, errors))
        return false;
    struct stat info{};
    std::error_code code;
    std::filesystem::recursive_directory_iterator iterator(root, code), end;
    if (code)
    {
        errors.push_back(
            {root, sandbox::detail::make_system_error("recursive_directory_iterator", code, root)});
        return false;
    }
    while (iterator != end)
    {
        const auto path = iterator->path();
        if (!inspect(path, info, errors))
            iterator.disable_recursion_pending();
        iterator.increment(code);
        if (code)
        {
            errors.push_back({path, sandbox::detail::make_system_error(
                                        "recursive_directory_iterator::increment", code, path)});
            return false;
        }
    }
    return errors.size() == before;
}

registry_result bind_permission(const registry_request& request)
{
    registry_result result;
    auto root_result = canonical_existing_path(request.path);
    if (root_result.error)
    {
        result.path_errors.push_back({request.path, std::move(*root_result.error)});
        return result;
    }
    std::filesystem::path root = std::move(*root_result.value);

    auto resource = std::make_shared<sandbox::detail::permission_resource>(-1);
    resource->directory_fd = ::open(root.c_str(), O_PATH | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (resource->directory_fd < 0)
    {
        const int code = errno;
        result.path_errors.push_back({
            request.path,
            sandbox::detail::make_system_error("open(registry_directory)", {code, std::generic_category()},
                                               root),
        });
        return result;
    }
    resource->path = root;

    auto identity = policy_identity(root, request.access);
    if (identity.error)
    {
        result.path_errors.push_back({request.path, std::move(*identity.error)});
        return result;
    }

    result.registered = registered_permission{
        root, request.access, std::move(*identity.value), {}, 0, std::move(resource), request.path,
    };
    return result;
}
} // namespace

registry_result apply_permissions(const registry_request& request, registry_mode mode)
{
    registry_result result;
    if (mode != registry_mode::refresh && mode != registry_mode::reconcile)
    {
        result.final_error = sandbox::detail::make_error("registry", "invalid_argument",
                                                         "unknown filesystem registration mode",
                                                         {{"mode", static_cast<unsigned int>(mode)}});
        return result;
    }

    if (!inspect_tree(request.path, result.path_errors))
        return result;

    return bind_permission(request);
}

registry_result reuse_permissions(const registry_request& request) { return bind_permission(request); }

release_result release_permissions(const std::filesystem::path& path)
{
    release_result result;
    (void)inspect_root(path, result.path_errors);
    return result;
}
} // namespace sandbox::detail::filesystem::linux
