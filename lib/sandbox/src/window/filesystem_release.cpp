#include "filesystem_operations.h"
#include "acl.h"
#include "acl_tree.h"
#include "acl_lock.h"
#include "identity.h"

namespace sandbox::detail::filesystem::windows
{
    void release_one(const std::filesystem::path& path, permission access, release_result& result)
    {
        const auto root = canonical_existing_path(path);
        auto identity = derive_capability_identity(root, access);
        with_acl_lock(root, result, identity.sid_string, [&]
        {
            acl_tree_cursor cursor(path, acl_tree_operation::revoke);
            for (;;)
            {
                const auto errors_before = result.path_errors.size();
                auto batch = cursor.next(result.path_errors);
                if (!cursor.valid() || result.path_errors.size() != errors_before) return false;
                if (!with_acl_lock(root, result, {}, [&]
                {
                    for (const auto& path : batch.paths)
                    {
                        try { (void)revoke_acl(path, identity.sid()); }
                        catch (...)
                        {
                            result.path_errors.push_back({path,
                                sandbox::detail::capture_exception("filesystem", std::current_exception())});
                            return false;
                        }
                    }
                    return true;
                })) return false;
                if (batch.finished) return true;
            }
        });
    }
}


