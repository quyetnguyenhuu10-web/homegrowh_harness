#pragma once

#include "../../access/registry.h"
#include "configs/registry_config.h"

#include <filesystem>
#include <vector>

namespace sandbox::detail::filesystem::windows
{
    inline constexpr std::size_t acl_batch_limit = configs::acl_batch_limit;

    enum class acl_tree_operation { grant, revoke };

    struct acl_batch
    {
        std::vector<std::filesystem::path> paths;
        bool finished = false;
    };

    // Traversal happens outside the shared ACL lock. One batch counts every
    // encountered path, including unsupported objects reported as errors.
    class acl_tree_cursor
    {
    public:
        acl_tree_cursor(const std::filesystem::path& root, acl_tree_operation operation);
        acl_batch next(std::vector<registry_path_error>& path_errors);
        bool valid() const noexcept { return valid_; }

    private:
        std::filesystem::path root_;
        acl_tree_operation operation_;
        std::filesystem::recursive_directory_iterator iterator_;
        bool started_ = false;
        bool valid_ = false;
    };
}

