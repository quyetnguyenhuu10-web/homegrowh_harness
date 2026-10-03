#include "filesystem_operations.h"
#include "../permission_resource.h"
#include "acl.h"
#include "acl_tree.h"
#include "acl_lock.h"
#include "identity.h"

namespace sandbox::detail::filesystem::windows
{
    void apply_one(const registry_request& request, registry_mode mode, registry_result& result)
    {
        const auto root = canonical_existing_path(request.path);
        auto identity = derive_capability_identity(root, request.access);
        with_acl_lock(root, result, identity.sid_string, [&]
        {
            const auto errors_before = result.path_errors.size();
            std::size_t changed = 0;
            acl_tree_cursor cursor(request.path, acl_tree_operation::grant);
            for (;;)
            {
                auto batch = cursor.next(result.path_errors);
                if (!cursor.valid()) return false;
                if (!with_acl_lock(root, result, {}, [&]
                {
                    for (const auto& path : batch.paths)
                    {
                        try { changed += apply_object_acl(path, identity.sid(), request.access, mode) ? 1 : 0; }
                        catch (...) { result.path_errors.push_back({path,
                            sandbox::detail::capture_exception("filesystem", std::current_exception())}); }
                    }
                    return true;
                })) return false;
                if (batch.finished)
                {
                    if (result.path_errors.size() != errors_before) return false;
                    auto resource = std::make_shared<sandbox::detail::permission_resource>();
                    resource->path = root;
                    resource->sid = identity.sid_string;
                    result.registered = registered_permission{root, request.access,
                        std::move(identity.name), std::move(identity.sid_string), changed,
                        std::move(resource), request.path};
                    return true;
                }
            }
        });
    }
}


