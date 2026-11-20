#pragma once

#include "../../access/permission.shared_leaf.h"

namespace sandbox::detail::filesystem::windows
{
// One registration owns canonical path resolution, capability identity,
// ACL-lock lifetime, batches, ancestor grants and rollback.
registry_result apply_permissions(const registry_request& request, registry_mode mode);
registry_result reuse_permissions(const registry_request& request);
release_result release_permissions(const std::filesystem::path& path);
} // namespace sandbox::detail::filesystem::windows
