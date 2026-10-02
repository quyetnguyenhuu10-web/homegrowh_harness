#include <registry.h>

#include "window/acl_tree.h"
#include "window/error.h"
#include "window/identity.h"
#include "window/state.h"

#include <atomic>
#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iostream>
#include <thread>

namespace
{
    namespace windows = sandbox::detail::filesystem::windows;

    void require(bool value, const char* message)
    {
        if (!value)
            sandbox::detail::throw_error(sandbox::detail::make_error(
                "registry_batch_test", "assertion_error", message));
    }

    void require_success(const sandbox::registry_result& result)
    {
        if (result.final_error)
            sandbox::detail::throw_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            sandbox::detail::throw_error(sandbox::Error(result.path_errors.front().error));
        require(result.permissions.size() == 1, "registration did not return one permission");
    }

    void require_success(const sandbox::release_result& result)
    {
        if (result.final_error)
            sandbox::detail::throw_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            sandbox::detail::throw_error(sandbox::Error(result.path_errors.front().error));
    }

    void write_fixture(const std::filesystem::path& path)
    {
        errno = 0;
        std::ofstream stream(path);
        if (!stream)
            sandbox::detail::throw_error(sandbox::detail::make_system_error(
                "open_test_fixture", {errno, std::generic_category()}, path));
        stream << "batch fixture";
        stream.close();
        if (!stream)
            sandbox::detail::throw_error(sandbox::detail::make_system_error(
                "write_test_fixture", {errno, std::generic_category()}, path));
    }

    bool contains_sid(const std::filesystem::path& path, PSID sid)
    {
        DWORD size = 0;
        if (!GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, nullptr, 0, &size))
        {
            const DWORD code = GetLastError();
            if (code != ERROR_INSUFFICIENT_BUFFER)
                windows::throw_win32("GetFileSecurityW(size)", code, path);
        }
        std::vector<unsigned char> bytes(size);
        if (!GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, bytes.data(), size, &size))
            windows::throw_win32("GetFileSecurityW", GetLastError(), path);
        PACL acl = nullptr;
        BOOL present = FALSE;
        BOOL defaulted = FALSE;
        if (!GetSecurityDescriptorDacl(bytes.data(), &present, &acl, &defaulted))
            windows::throw_win32("GetSecurityDescriptorDacl", GetLastError(), path);
        if (!present || !acl)
            return false;
        for (DWORD index = 0; index < acl->AceCount; ++index)
        {
            void* raw = nullptr;
            if (!GetAce(acl, index, &raw))
                windows::throw_win32("GetAce", GetLastError(), path);
            const auto* header = static_cast<const ACE_HEADER*>(raw);
            if (header->AceType != ACCESS_ALLOWED_ACE_TYPE
                && header->AceType != ACCESS_DENIED_ACE_TYPE)
                continue;
            auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
            if (EqualSid(reinterpret_cast<PSID>(&ace->SidStart), sid))
                return true;
        }
        return false;
    }

    std::size_t count_sid(const std::vector<std::filesystem::path>& paths, PSID sid)
    {
        std::size_t count = 0;
        for (const auto& path : paths)
            count += contains_sid(path, sid) ? 1 : 0;
        return count;
    }

    // Observe actual ACLs while owning the same named mutex as production.
    // A recursive OS propagation or one lock across the whole tree fails this.
    void observe_batches(
        const std::filesystem::path& root,
        const std::vector<std::filesystem::path>& paths, PSID sid,
        bool granting, const std::function<void()>& action,
        const std::function<void()>& on_partial = {}, bool stop_after_partial = false)
    {
        std::atomic<bool> complete{false};
        std::optional<sandbox::Error> worker_error;
        std::thread worker([&]
        {
            try { action(); }
            catch (...) { worker_error = sandbox::detail::capture_exception(
                "registry_batch_worker", std::current_exception()); }
            complete.store(true);
        });
        bool observed_partial = false;
        std::optional<sandbox::Error> observer_error;
        try
        {
            while (!complete.load())
            {
                bool partial = false;
                {
                    windows::registry_state_lock lock;
                    auto state = windows::load_registry_state(windows::registry_state_path());
                    const auto* entry = windows::find_registry_entry(
                        state, root, sandbox::permission::read_only);
                    if (entry && !entry->acl_ready)
                    {
                        const auto count = count_sid(paths, sid);
                        const auto processed = granting ? count : paths.size() - count;
                        require(processed % windows::acl_batch_limit == 0,
                            "ACL updates escaped the configured lock batch");
                        partial = count != 0 && count != paths.size();
                        if (partial)
                        {
                            const auto reuse = sandbox::registry(
                                {{root, sandbox::permission::read_only}}, false);
                            require(reuse.permissions.empty(), "pending batch was reusable");
                            require(reuse.path_errors.size() == 1
                                && reuse.path_errors.front().error.type == "incomplete_registration",
                                "pending batch lost its original incomplete-registration error");
                            const nlohmann::json error = reuse.path_errors.front().error;
                            require(error.size() == 6 && error.at("data").is_array()
                                && error.at("causes").is_array(), "batch error schema changed");
                        }
                    }
                    if (auto error = lock.close())
                        sandbox::detail::throw_error(std::move(*error));
                }
                if (partial && !observed_partial)
                {
                    observed_partial = true;
                    if (on_partial)
                        on_partial();
                    if (stop_after_partial)
                        break;
                }
                std::this_thread::yield();
            }
        }
        catch (...)
        {
            observer_error = sandbox::detail::capture_exception(
                "registry_batch_observer", std::current_exception());
        }
        worker.join();
        if (worker_error)
        {
            if (observer_error)
                worker_error->causes.push_back(std::move(*observer_error));
            sandbox::detail::throw_error(std::move(*worker_error));
        }
        if (observer_error)
            sandbox::detail::throw_error(std::move(*observer_error));
        require(observed_partial, "shared registry mutex was not available between batches");
    }

    void run_fixture(const std::filesystem::path& fixture)
    {
        const auto root = fixture / "tree";
        const auto unrelated = fixture / "other";
        std::filesystem::create_directories(root);
        std::filesystem::create_directories(unrelated);
        write_fixture(unrelated / "other.txt");
        std::vector<std::filesystem::path> paths{root};
        const std::size_t file_count = 2 * windows::acl_batch_limit + 5;
        for (std::size_t index = 0; index < file_count; ++index)
        {
            paths.push_back(root / (std::to_string(index) + ".txt"));
            write_fixture(paths.back());
        }

        windows::acl_tree_cursor cursor(root, windows::acl_tree_operation::grant);
        std::vector<sandbox::registry_path_error> errors;
        for (std::size_t remaining = paths.size(); remaining != 0;)
        {
            const auto expected = std::min(windows::acl_batch_limit, remaining);
            const auto batch = cursor.next(errors);
            require(batch.paths.size() == expected, "tree cursor batch boundary mismatch");
            remaining -= expected;
            require(batch.finished == (remaining == 0), "tree cursor completion mismatch");
        }
        require(errors.empty(), "tree cursor returned a fixture error");
        auto identity = windows::derive_capability_identity(root, sandbox::permission::read_only);

        observe_batches(root, paths, identity.sid(), true, [&]
        {
            require_success(sandbox::registry({{root, sandbox::permission::read_only}}, true));
        }, [&]
        {
            require_success(sandbox::registry({{unrelated, sandbox::permission::read_only}}, true));
        });
        require(count_sid(paths, identity.sid()) == paths.size(), "grant missed a batch tail");
        require_success(sandbox::registry({{root, sandbox::permission::read_only}}, false));
        require_success(sandbox::registry({{unrelated, sandbox::permission::read_only}}, false));

        // Future children inherit even though existing objects were updated singly.
        paths.push_back(root / "future");
        std::filesystem::create_directories(paths.back());
        paths.push_back(root / "future" / "future.txt");
        write_fixture(paths.back());
        require(count_sid(paths, identity.sid()) == paths.size(), "future children lost inheritance");
        observe_batches(root, paths, identity.sid(), false,
            [&] { require_success(sandbox::release(root)); });
        require(count_sid(paths, identity.sid()) == 0, "release left explicit/inherited SID copies");
        require_success(sandbox::registry({{unrelated, sandbox::permission::read_only}}, false));

        // Release of the same SID waits outside the shared mutex while refresh
        // finishes, then revokes the completed tree rather than racing its tail.
        std::thread releaser;
        std::optional<sandbox::Error> release_error;
        try
        {
            observe_batches(root, paths, identity.sid(), true, [&]
            {
                require_success(sandbox::registry({{root, sandbox::permission::read_only}}, true));
            }, [&]
            {
                releaser = std::thread([&]
                {
                    try { require_success(sandbox::release(root)); }
                    catch (...) { release_error = sandbox::detail::capture_exception(
                        "concurrent_release", std::current_exception()); }
                });
            }, true);
        }
        catch (...)
        {
            if (releaser.joinable())
                releaser.join();
            sandbox::detail::throw_error(sandbox::detail::capture_exception(
                "concurrent_refresh", std::current_exception()));
        }
        if (releaser.joinable())
            releaser.join();
        if (release_error)
            sandbox::detail::throw_error(std::move(*release_error));
        require(count_sid(paths, identity.sid()) == 0, "concurrent release raced a refresh batch");
        const auto reused = sandbox::registry({{root, sandbox::permission::read_only}}, false);
        require(reused.permissions.empty() && reused.path_errors.size() == 1
            && reused.path_errors.front().error.type == "not_registered",
            "concurrent release left ready state behind");
        require_success(sandbox::release_all());
    }
}

int main()
{
    std::filesystem::path fixture;
    std::optional<sandbox::Error> failure;
    try
    {
        fixture = std::filesystem::current_path() / ("sandbox-batch-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()));
        std::filesystem::create_directories(fixture);
        const int code = _wputenv_s(L"HOMEGROWPH_SANDBOX_REGISTRY_STATE",
            (fixture / "registry.state").c_str());
        if (code != 0)
            sandbox::detail::throw_error(sandbox::detail::make_system_error(
                "_wputenv_s", {code, std::generic_category()}));
        run_fixture(fixture);
    }
    catch (...)
    {
        failure = sandbox::detail::capture_exception("registry_batch_test", std::current_exception());
    }
    if (!fixture.empty())
    {
        try
        {
            require_success(sandbox::release_all());
            std::error_code code;
            std::filesystem::remove_all(fixture, code);
            if (code)
                sandbox::detail::throw_error(sandbox::detail::make_system_error(
                    "remove_test_fixture", code, fixture));
        }
        catch (...)
        {
            auto error = sandbox::detail::capture_exception("registry_batch_cleanup", std::current_exception());
            if (failure)
                failure->causes.push_back(std::move(error));
            else
                failure = std::move(error);
        }
    }
    if (failure)
    {
        std::cerr << nlohmann::json(*failure).dump() << '\n';
        return 1;
    }
    std::cout << "sandbox registry batch tests passed\n";
}
