#pragma once
#include <sandbox>
namespace sandbox::detail
{
struct release_result;
}
namespace sandbox::detail::filesystem
{
registry_result apply_permissions(const registry_request& request, registry_mode mode);
registry_result reuse_permissions(const registry_request& request);
release_result release_permissions(const std::filesystem::path& path);
} // namespace sandbox::detail::filesystem
