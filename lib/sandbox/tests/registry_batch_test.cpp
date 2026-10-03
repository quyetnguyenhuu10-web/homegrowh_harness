#include <sandbox>
#include "access/filesystem_access.h"
#include "windows/access/acl_tree.h"
#include "windows/access/acl_object.h"
#include "windows/access/acl_policy.h"
#include "windows/access/identity.h"
#include "windows/access/error.h"
#include "error/error_schema.h"

#include <chrono>
#include <cstdlib>
#include <fstream>
#include <future>
#include <iostream>

namespace
{
    namespace windows = sandbox::detail::filesystem::windows;

    [[noreturn]] void fail_error(sandbox::Error error)
    {
        std::cerr << nlohmann::json(error).dump(2) << '\n';
        std::exit(1);
    }

    void require(bool condition, const char* message)
    {
        if (!condition)
        {
            fail_error(sandbox::detail::make_error(
                "sandbox_registry_batch_test",
                "assertion_error",
                message));
        }
    }

    void success(const sandbox::registry_result& result)
    {
        if (result.final_error)
            fail_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            fail_error(sandbox::Error(result.path_errors.front().error));
        require(result.registered.has_value(), "batch registration did not complete");
    }

    bool contains(const std::filesystem::path& path, PSID sid)
    {
        windows::acl_object object(path);
        auto opened = object.open();
        if (opened.error) fail_error(std::move(*opened.error));
        auto inspected = object.inspect();
        if (inspected.error) fail_error(std::move(*inspected.error));
        auto read = object.read();
        if (read.error) fail_error(std::move(*read.error));

        bool found = false;
        if (auto* acl = object.dacl())
        {
            for (DWORD index = 0; index < acl->AceCount; ++index)
            {
                void* raw = nullptr;
                if (!GetAce(acl, index, &raw))
                    fail_error(windows::win32_error("GetAce", GetLastError(), path));
                auto ace = windows::read_capability_ace(path, raw);
                if (ace.error) fail_error(std::move(*ace.error));
                found = found || (*ace.value && EqualSid((*ace.value)->sid, sid));
            }
        }
        if (auto error = object.close()) fail_error(std::move(*error));
        return found;
    }

    void write_fixture(const std::filesystem::path& path)
    {
        errno = 0;
        std::ofstream stream(path, std::ios::binary);
        if (!stream)
        {
            fail_error(sandbox::detail::make_system_error(
                "open(batch fixture)",
                std::error_code(errno, std::generic_category()),
                path));
        }
        stream << "fixture";
        stream.close();
        if (!stream)
        {
            fail_error(sandbox::detail::make_system_error(
                "write(batch fixture)",
                std::error_code(errno, std::generic_category()),
                path));
        }
    }

    windows::capability_identity identity(
        const std::filesystem::path& root,
        sandbox::filesystem_access access)
    {
        auto result = windows::derive_capability_identity(root, access);
        if (result.error) fail_error(std::move(*result.error));
        return std::move(*result.value);
    }

    void run(const std::filesystem::path& root)
    {
        std::error_code fs_error;
        std::filesystem::create_directories(root, fs_error);
        if (fs_error)
            fail_error(sandbox::detail::make_system_error("create_directories", fs_error, root));

        const auto file_count = 2 * windows::acl_batch_limit + 5;
        std::vector<std::filesystem::path> paths{root};
        for (std::size_t index = 0; index < file_count; ++index)
        {
            paths.push_back(root / (std::to_string(index) + ".txt"));
            write_fixture(paths.back());
        }

        windows::acl_tree_cursor cursor(root, windows::acl_tree_operation::grant);
        std::vector<sandbox::registry_path_error> errors;
        std::size_t count = 0;
        std::size_t batches = 0;
        for (;;)
        {
            const auto batch = cursor.next(errors);
            require(batch.paths.size() <= windows::acl_batch_limit,
                "cursor exceeded batch limit");
            count += batch.paths.size();
            ++batches;
            if (batch.finished) break;
        }
        require(errors.empty() && count == paths.size() && batches == 3,
            "cursor lost a batch tail");

        std::promise<void> begin;
        auto signal = begin.get_future().share();
        auto reader = std::async(std::launch::async, [&]
        {
            signal.wait();
            return sandbox::registry(
                {root, sandbox::filesystem_access::read_only},
                sandbox::registry_mode::refresh);
        });
        auto writer = std::async(std::launch::async, [&]
        {
            signal.wait();
            return sandbox::registry(
                {root, sandbox::filesystem_access::read_write},
                sandbox::registry_mode::refresh);
        });
        begin.set_value();

        const auto read_result = reader.get();
        const auto write_result = writer.get();
        success(read_result);
        success(write_result);
        require(read_result.registered->updated_objects == paths.size()
                && write_result.registered->updated_objects == paths.size(),
            "refresh skipped a batch");

        auto read_identity = identity(root, sandbox::filesystem_access::read_only);
        auto write_identity = identity(root, sandbox::filesystem_access::read_write);
        for (const auto& path : paths)
        {
            require(contains(path, read_identity.sid())
                    && contains(path, write_identity.sid()),
                "concurrent ACL updates lost another identity");
        }

        const auto checked = sandbox::registry(
            {root, sandbox::filesystem_access::read_only},
            sandbox::registry_mode::reconcile);
        success(checked);
        require(checked.registered->updated_objects == 0,
            "healthy multi-batch tree was rewritten");

        const auto released = sandbox::detail::filesystem::release_permissions(root);
        if (released.final_error)
            fail_error(sandbox::Error(*released.final_error));
        if (!released.path_errors.empty())
            fail_error(sandbox::Error(released.path_errors.front().error));

        for (const auto& path : paths)
        {
            require(!contains(path, read_identity.sid())
                    && !contains(path, write_identity.sid()),
                "release left a capability");
        }
    }
}

int main()
{
    const auto root = std::filesystem::current_path()
        / ("sandbox-batch-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()));

    run(root);

    std::error_code cleanup_error;
    std::filesystem::remove_all(root, cleanup_error);
    if (cleanup_error)
        fail_error(sandbox::detail::make_system_error("remove_fixture", cleanup_error, root));

    std::cout << "native sandbox batch tests passed\n";
    return 0;
}