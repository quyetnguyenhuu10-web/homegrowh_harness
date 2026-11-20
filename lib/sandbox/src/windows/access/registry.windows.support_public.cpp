#include "registry.windows.support_public.h"

#include "../../access/permission.shared_leaf.h"
#include "../../error/error.shared_leaf.h"
#include "acl.h"
#include "acl_tree.h"
#include "acl_lock.h"
#include "ancestor_paths.h"
#include "identity.h"

#include <memory>
#include <utility>
#include <vector>

namespace sandbox::detail::filesystem::windows
{
namespace
{
void apply_one(const registry_request& request, registry_mode mode, registry_result& result)
{
    auto root_result = canonical_existing_path(request.path);
    if (root_result.error)
    {
        result.path_errors.push_back({request.path, std::move(*root_result.error)});
        return;
    }
    std::filesystem::path root = std::move(*root_result.value);

    auto identity_result = derive_capability_identity(root, request.access);
    if (identity_result.error)
    {
        result.path_errors.push_back({request.path, std::move(*identity_result.error)});
        return;
    }
    capability_identity identity = std::move(*identity_result.value);

    (void)with_acl_lock(
        root, result, identity.sid_string,
        [&]() -> Result<bool>
        {
            std::size_t changed = 0;
            if (request.traverse_ancestors)
            {
                // Before granting access to the actual tree, establish a
                // non-inheriting FILE_TRAVERSE path for the same capability.
                // Ancestor ACE failures must not silently become wider rights.
                std::vector<std::filesystem::path> modified;
                const auto rollback = [&]()
                {
                    for (auto it = modified.rbegin(); it != modified.rend(); ++it)
                    {
                        auto revoked = revoke_acl(*it, identity.sid());
                        if (revoked.error)
                            result.path_errors.push_back({*it, std::move(*revoked.error)});
                    }
                };
                for (const auto& ancestor : ancestor_paths(root))
                {
                    auto applied = apply_traverse_acl(ancestor, identity.sid(), mode);
                    if (applied.error)
                    {
                        result.path_errors.push_back({ancestor, std::move(*applied.error)});
                        rollback();
                        return Result<bool>::success(false);
                    }
                    if (*applied.value)
                    {
                        modified.push_back(ancestor);
                        ++changed;
                    }
                }
            }
            acl_tree_cursor cursor(request.path, acl_tree_operation::grant);
            for (;;)
            {
                auto batch = cursor.next(result.path_errors);
                if (!cursor.valid())
                {
                    bool value = false;
                    return Result<bool>::success(std::move(value));
                }

                const bool locked =
                    with_acl_lock(root, result, {},
                                  [&]() -> Result<bool>
                                  {
                                      for (const auto& path : batch.paths)
                                      {
                                          auto applied =
                                              apply_object_acl(path, identity.sid(), request.access, mode);
                                          if (applied.error)
                                          {
                                              result.path_errors.push_back({path, std::move(*applied.error)});
                                              continue;
                                          }
                                          if (*applied.value)
                                              ++changed;
                                      }
                                      bool value = true;
                                      return Result<bool>::success(std::move(value));
                                  });
                if (!locked)
                {
                    bool value = false;
                    return Result<bool>::success(std::move(value));
                }

                if (batch.finished)
                {
                    auto resource = std::make_shared<sandbox::detail::permission_resource>();
                    resource->path = root;
                    resource->sid = identity.sid_string;
                    result.registered = registered_permission{
                        root,
                        request.access,
                        std::move(identity.name),
                        std::move(identity.sid_string),
                        changed,
                        std::move(resource),
                        request.path,
                    };
                    bool value = true;
                    return Result<bool>::success(std::move(value));
                }
            }
        });
}

void release_one(const std::filesystem::path& path, filesystem_access access, release_result& result)
{
    auto root_result = canonical_existing_path(path);
    if (root_result.error)
    {
        result.path_errors.push_back({path, std::move(*root_result.error)});
        return;
    }
    std::filesystem::path root = std::move(*root_result.value);

    auto identity_result = derive_capability_identity(root, access);
    if (identity_result.error)
    {
        result.path_errors.push_back({path, std::move(*identity_result.error)});
        return;
    }
    capability_identity identity = std::move(*identity_result.value);

    (void)with_acl_lock(
        root, result, identity.sid_string,
        [&]() -> Result<bool>
        {
            acl_tree_cursor cursor(path, acl_tree_operation::revoke);
            for (;;)
            {
                const auto errors_before = result.path_errors.size();
                auto batch = cursor.next(result.path_errors);
                if (!cursor.valid() || result.path_errors.size() != errors_before)
                {
                    bool value = false;
                    return Result<bool>::success(std::move(value));
                }

                const bool locked =
                    with_acl_lock(root, result, {},
                                  [&]() -> Result<bool>
                                  {
                                      for (const auto& item : batch.paths)
                                      {
                                          auto revoked = revoke_acl(item, identity.sid());
                                          if (revoked.error)
                                          {
                                              result.path_errors.push_back({item, std::move(*revoked.error)});
                                              bool value = false;
                                              return Result<bool>::success(std::move(value));
                                          }
                                      }
                                      bool value = true;
                                      return Result<bool>::success(std::move(value));
                                  });
                if (!locked)
                {
                    bool value = false;
                    return Result<bool>::success(std::move(value));
                }
                if (batch.finished)
                {
                    // Each capability SID is derived from the requested tree,
                    // so removing its ancestor traversal cannot affect other
                    // workspaces or independent capabilities.
                    for (const auto& ancestor : ancestor_paths(root))
                    {
                        auto revoked = revoke_acl(ancestor, identity.sid());
                        if (revoked.error)
                        {
                            result.path_errors.push_back({ancestor, std::move(*revoked.error)});
                            return Result<bool>::success(false);
                        }
                    }
                    bool value = true;
                    return Result<bool>::success(std::move(value));
                }
            }
        });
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
    apply_one(request, mode, result);
    return result;
}

registry_result reuse_permissions(const registry_request& request)
{
    registry_result result;
    auto root_result = canonical_existing_path(request.path);
    if (root_result.error)
    {
        result.path_errors.push_back({request.path, std::move(*root_result.error)});
        return result;
    }
    std::filesystem::path root = std::move(*root_result.value);

    auto identity_result = derive_capability_identity(root, request.access);
    if (identity_result.error)
    {
        result.path_errors.push_back({request.path, std::move(*identity_result.error)});
        return result;
    }
    capability_identity identity = std::move(*identity_result.value);

    // Reuse must never silently accept an incomplete ancestor path.
    // This is read-only: apply=false never changes host ACLs.
    if (request.traverse_ancestors)
    {
        for (const auto& ancestor : ancestor_paths(root))
        {
            auto compatible = compatible_traverse_acl(ancestor, identity.sid());
            if (compatible.error)
            {
                result.path_errors.push_back({ancestor, std::move(*compatible.error)});
                return result;
            }
            if (!*compatible.value)
            {
                result.path_errors.push_back(
                    {ancestor, sandbox::detail::make_error(
                                   "reuse_traverse_acl", "permission_not_registered",
                                   "Ancestor FILE_TRAVERSE capability is not registered; apply access first",
                                   {{{"path", sandbox::detail::error_path_text(ancestor)}}})});
                return result;
            }
        }
    }

    auto resource = std::make_shared<sandbox::detail::permission_resource>();
    resource->path = root;
    resource->sid = identity.sid_string;
    result.registered = registered_permission{
        root,
        request.access,
        std::move(identity.name),
        std::move(identity.sid_string),
        0,
        std::move(resource),
        request.path,
    };
    return result;
}

release_result release_permissions(const std::filesystem::path& path)
{
    release_result result;
    for (const auto access : {filesystem_access::read_only, filesystem_access::read_write})
    {
        release_one(path, access, result);
        if (result.final_error)
            break;
    }
    return result;
}
} // namespace sandbox::detail::filesystem::windows
