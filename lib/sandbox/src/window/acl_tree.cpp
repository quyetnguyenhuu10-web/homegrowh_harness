#include "acl_tree.h"

#include "acl.h"
#include "error.h"

namespace sandbox::detail::filesystem::windows
{
    acl_tree_cursor::acl_tree_cursor(
        const std::filesystem::path& root, acl_tree_operation operation)
        : root_(root), operation_(operation)
    {
    }

    acl_batch acl_tree_cursor::next(std::vector<registry_path_error>& path_errors)
    {
        acl_batch batch;
        batch.paths.reserve(acl_batch_limit);
        std::size_t visited = 0;
        if (!started_)
        {
            started_ = true;
            const DWORD attributes = GetFileAttributesW(root_.c_str());
            if (attributes == INVALID_FILE_ATTRIBUTES)
            {
                path_errors.push_back({root_, sandbox::detail::make_native_error(
                    "GetFileAttributesW", GetLastError(), root_)});
                batch.finished = true;
                return batch;
            }
            const bool directory = (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            const bool reparse = (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
            if (reparse || (!directory && operation_ == acl_tree_operation::grant))
            {
                path_errors.push_back({root_, sandbox::detail::make_error(
                    "walk_acl_tree", "unsupported_path",
                    reparse ? "reparse points are not supported"
                            : "sandbox filesystem permissions require a directory",
                    {{"path", sandbox::detail::error_path_text(root_)},
                     {"reason", reparse ? "reparse_point" : "not_directory"}})});
                batch.finished = true;
                return batch;
            }
            valid_ = true;
            batch.paths.push_back(root_);
            ++visited;
            if (directory)
            {
                std::error_code error;
                iterator_ = std::filesystem::recursive_directory_iterator(root_, error);
                if (error)
                {
                    path_errors.push_back({root_, sandbox::detail::make_system_error(
                        "recursive_directory_iterator", error, root_)});
                    batch.finished = true;
                    return batch;
                }
            }
        }

        const std::filesystem::recursive_directory_iterator end;
        while (iterator_ != end && visited < acl_batch_limit)
        {
            const std::filesystem::path path = iterator_->path();
            ++visited;
            if (operation_ == acl_tree_operation::grant)
            {
                if (inspect_registry_path(path, path_errors))
                    batch.paths.push_back(path);
                else
                {
                    std::error_code error;
                    if (iterator_->is_directory(error))
                        iterator_.disable_recursion_pending();
                    if (error)
                        path_errors.push_back({path, sandbox::detail::make_system_error(
                            "directory_entry::is_directory", error, path)});
                }
            }
            else
            {
                const DWORD attributes = GetFileAttributesW(path.c_str());
                if (attributes == INVALID_FILE_ATTRIBUTES)
                {
                    path_errors.push_back({path, sandbox::detail::make_native_error(
                        "GetFileAttributesW", GetLastError(), path)});
                    batch.finished = true;
                    return batch;
                }
                if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
                {
                    if ((attributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
                        iterator_.disable_recursion_pending();
                }
                else
                    batch.paths.push_back(path);
            }

            std::error_code error;
            iterator_.increment(error);
            if (error)
            {
                path_errors.push_back({path, sandbox::detail::make_system_error(
                    "recursive_directory_iterator::increment", error, path)});
                iterator_ = end;
                break;
            }
        }
        batch.finished = iterator_ == end;
        return batch;
    }
}
