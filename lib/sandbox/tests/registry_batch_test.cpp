#include <sandbox>
#include "filesystem_access.h"
#include "window/acl_tree.h"
#include "window/acl_object.h"
#include "window/acl_policy.h"
#include "window/identity.h"
#include "window/error.h"
#include "error_schema.h"
#include <chrono>
#include <fstream>
#include <future>
#include <iostream>

namespace
{
    namespace windows = sandbox::detail::filesystem::windows;
    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }
    void success(const sandbox::registry_result& result)
    {
        if (result.final_error) sandbox::detail::throw_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty()) sandbox::detail::throw_error(sandbox::Error(result.path_errors.front().error));
        require(result.registered.has_value(), "batch registration did not complete");
    }
    bool contains(const std::filesystem::path& path, PSID sid)
    {
        windows::acl_object object(path);
        object.inspect(); object.read();
        bool found = false;
        if (auto* acl = object.dacl())
            for (DWORD index = 0; index < acl->AceCount; ++index)
            {
                void* raw = nullptr;
                if (!GetAce(acl, index, &raw)) windows::throw_win32("GetAce", GetLastError(), path);
                const auto ace = windows::read_capability_ace(path, raw);
                found = found || (ace && EqualSid(ace->sid, sid));
            }
        if (auto error = object.close()) sandbox::detail::throw_error(std::move(*error));
        return found;
    }
    void run(const std::filesystem::path& root)
    {
        std::filesystem::create_directories(root);
        const auto file_count = 2 * windows::acl_batch_limit + 5;
        std::vector<std::filesystem::path> paths{root};
        for (std::size_t i = 0; i < file_count; ++i)
        {
            paths.push_back(root / (std::to_string(i) + ".txt"));
            std::ofstream stream(paths.back(), std::ios::binary);
            if (!stream) throw std::system_error(errno, std::generic_category(), paths.back().string());
            stream << "fixture";
            stream.close();
            if (!stream) throw std::system_error(errno, std::generic_category(), paths.back().string());
        }
        windows::acl_tree_cursor cursor(root, windows::acl_tree_operation::grant);
        std::vector<sandbox::registry_path_error> errors;
        std::size_t count = 0, batches = 0;
        for (;;)
        {
            const auto batch = cursor.next(errors);
            require(batch.paths.size() <= windows::acl_batch_limit, "cursor exceeded batch limit");
            count += batch.paths.size(); ++batches;
            if (batch.finished) break;
        }
        require(errors.empty() && count == paths.size() && batches == 3, "cursor lost a batch tail");

        // Concurrent independent identities must preserve each other's ACEs.
        // Futures block on completion; no observer polling or state-file checks.
        std::promise<void> begin;
        auto signal = begin.get_future().share();
        auto reader = std::async(std::launch::async, [&]
        {
            signal.wait();
            return sandbox::registry({root, sandbox::permission::read_only}, sandbox::registry_mode::refresh);
        });
        auto writer = std::async(std::launch::async, [&]
        {
            signal.wait();
            return sandbox::registry({root, sandbox::permission::read_write}, sandbox::registry_mode::refresh);
        });
        begin.set_value();
        const auto read_result = reader.get();
        const auto write_result = writer.get();
        success(read_result); success(write_result);
        require(read_result.registered->updated_objects == paths.size()
            && write_result.registered->updated_objects == paths.size(), "refresh skipped a batch");
        auto read_identity = windows::derive_capability_identity(root, sandbox::permission::read_only);
        auto write_identity = windows::derive_capability_identity(root, sandbox::permission::read_write);
        for (const auto& path : paths)
            require(contains(path, read_identity.sid()) && contains(path, write_identity.sid()),
                "concurrent ACL updates lost another identity");
        const auto checked = sandbox::registry({root, sandbox::permission::read_only},
            sandbox::registry_mode::reconcile);
        success(checked);
        require(checked.registered->updated_objects == 0, "healthy multi-batch tree was rewritten");
        const auto released = sandbox::detail::filesystem::release_permissions(root);
        if (released.final_error) sandbox::detail::throw_error(sandbox::Error(*released.final_error));
        require(released.path_errors.empty(), "native release lost a batch");
        for (const auto& path : paths)
            require(!contains(path, read_identity.sid()) && !contains(path, write_identity.sid()),
                "release left an explicit or inherited capability");
    }
}

int main()
{
    const auto root = std::filesystem::current_path()
        / ("sandbox-batch-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    std::optional<sandbox::Error> failure;
    try { run(root); }
    catch (...) { failure = sandbox::detail::capture_exception("registry_batch_test", std::current_exception()); }
    std::error_code code;
    std::filesystem::remove_all(root, code);
    if (code)
    {
        auto cleanup = sandbox::detail::make_system_error("remove_fixture", code, root);
        if (failure) failure->causes.push_back(std::move(cleanup)); else failure = std::move(cleanup);
    }
    if (failure) { std::cerr << nlohmann::json(*failure).dump() << '\n'; return 1; }
    std::cout << "native sandbox batch tests passed\n";
}

