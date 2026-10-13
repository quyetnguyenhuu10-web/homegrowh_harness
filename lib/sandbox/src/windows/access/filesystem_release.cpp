#include "filesystem_operations.h"
#include "acl.h"
#include "acl_tree.h"
#include "acl_lock.h"
#include "ancestor_paths.h"
#include "identity.h"

namespace sandbox::detail::filesystem::windows
{
    void release_one(
        const std::filesystem::path& path,
        filesystem_access access,
        release_result& result)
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

        (void)with_acl_lock(root, result, identity.sid_string, [&]() -> Result<bool>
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

                const bool locked = with_acl_lock(root, result, {}, [&]() -> Result<bool>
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
}
