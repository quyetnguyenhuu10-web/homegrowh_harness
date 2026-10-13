#include "filesystem_operations.h"
#include "../../access/permission_resource.h"
#include "acl.h"
#include "acl_tree.h"
#include "acl_lock.h"
#include "ancestor_paths.h"
#include "identity.h"

namespace sandbox::detail::filesystem::windows
{
    void apply_one(
        const registry_request& request,
        registry_mode mode,
        registry_result& result)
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

        (void)with_acl_lock(root, result, identity.sid_string, [&]() -> Result<bool>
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
                    auto applied = apply_traverse_acl(
                        ancestor, identity.sid(), mode);
                    if (applied.error)
                    {
                        result.path_errors.push_back({ancestor, std::move(*applied.error)});
                        rollback();
                        return Result<bool>::success(false);
                    }
                    if (*applied.value) { modified.push_back(ancestor); ++changed; }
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

                const bool locked = with_acl_lock(root, result, {}, [&]() -> Result<bool>
                {
                    for (const auto& path : batch.paths)
                    {
                        auto applied = apply_object_acl(
                            path,
                            identity.sid(),
                            request.access,
                            mode);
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
}
