#include "filesystem.h"
#include "filesystem_operations.h"
#include "identity.h"
#include "acl.h"
#include "ancestor_paths.h"
#include "../../access/permission_resource.h"
#include "../../error/error_schema.h"

namespace sandbox::detail::filesystem::windows
{
    registry_result apply_permissions(
        const registry_request& request,
        registry_mode mode)
    {
        registry_result result;
        if (mode != registry_mode::refresh && mode != registry_mode::reconcile)
        {
            result.final_error = sandbox::detail::make_error(
                "registry",
                "invalid_argument",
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
                    result.path_errors.push_back({ancestor, sandbox::detail::make_error(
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
            if (result.final_error) break;
        }
        return result;
    }
}
