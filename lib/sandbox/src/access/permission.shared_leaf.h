#pragma once
// @shared-leaf-reason: Registry and process leaves exchange the same bound permission
// resource identity; path/SID/descriptor ownership and its borrowed access view
// must remain one representation across separately compiled operations.
// @shared-leaf-alternatives: Public sequencing cannot replace the resource type in
// leaf inputs or its last-owner cleanup; merging registry/process workflows or
// private copies would couple operations or split shared_ptr ownership identity.
#include <sandbox>
#include <memory>

#include <filesystem>
#include <string>

#if defined(__linux__)
#include <cerrno>
#include <unistd.h>
#endif

namespace sandbox::detail
{
struct permission_resource final
{
    std::filesystem::path path;
    std::wstring sid;
#if defined(__linux__)
    explicit permission_resource(int descriptor) noexcept : directory_fd(descriptor) {}
    ~permission_resource()
    {
        if (directory_fd >= 0 && ::close(directory_fd) != 0)
            cleanup_code = errno;
    }
    int directory_fd = -1;
    int cleanup_code = 0;
#else
    permission_resource() = default;
#endif
    permission_resource(const permission_resource&) = delete;
    permission_resource& operator=(const permission_resource&) = delete;
};
} // namespace sandbox::detail

namespace sandbox::detail
{
struct bound_permission
{
    std::filesystem::path path;
    filesystem_access access = filesystem_access::read_only;
    std::wstring sid;
    std::shared_ptr<const permission_resource> resource;
};
} // namespace sandbox::detail

namespace sandbox::detail
{
// Data-only bound-resource snapshot and cleanup result; Public owns selection and workflow.
struct process_config
{
    std::vector<bound_permission> filesystem;
    network_access network = network_access::none;
};
struct release_result
{
    std::optional<Error> final_error;
    std::vector<registry_path_error> path_errors;
};
} // namespace sandbox::detail
