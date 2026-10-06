#include <sandbox>

#include "access/filesystem_access.h"
#include "error/error_schema.h"
#include "link_fixture.h"

#include <chrono>
#include <cstdlib>
#include <fstream>
#include <iostream>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include "windows/access/identity.h"
#include <thread>
#endif

namespace
{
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
                "sandbox_registry_test",
                "assertion_error",
                message));
        }
    }

    void require_success(const sandbox::Result<void>& result)
    {
        if (result.error)
            fail_error(sandbox::Error(*result.error));
    }

    void write_fixture(const std::filesystem::path& path)
    {
        errno = 0;
        std::ofstream stream(path, std::ios::binary);
        if (!stream)
        {
            fail_error(sandbox::detail::make_system_error(
                "open(test fixture)",
                std::error_code(errno, std::generic_category()),
                path));
        }
        stream << "fixture";
        stream.close();
        if (!stream)
        {
            fail_error(sandbox::detail::make_system_error(
                "write(test fixture)",
                std::error_code(errno, std::generic_category()),
                path));
        }
    }

    const sandbox::registered_permission& success(
        const sandbox::registry_result& result)
    {
        if (result.final_error)
            fail_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            fail_error(sandbox::Error(result.path_errors.front().error));
        require(result.registered.has_value(), "registry did not return a permission");
        return *result.registered;
    }

    void released(const sandbox::detail::release_result& result)
    {
        if (result.final_error)
            fail_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            fail_error(sandbox::Error(result.path_errors.front().error));
    }

    void verify_link_error(
        const sandbox::registry_result& result,
        const std::filesystem::path& path,
        bool root_request)
    {
        require(result.registered.has_value() != root_request && result.path_errors.size() == 1,
            root_request ? "filesystem link root was accepted" : "nested filesystem link invalidated registration");
        const auto& error = result.path_errors.front();
        require(error.path == path, "link rejection path changed");
        require(error.error.type == "unsupported_path", "link rejection type changed");
    }

    void apply_access_cases(const std::filesystem::path& root)
    {
        const auto first = root / "apply-first";
        const auto second = root / "apply-second";
        std::error_code error;
        std::filesystem::create_directories(first, error);
        if (error)
            fail_error(sandbox::detail::make_system_error("create_directories", error, first));
        std::filesystem::create_directories(second, error);
        if (error)
            fail_error(sandbox::detail::make_system_error("create_directories", error, second));

        auto first_applied = sandbox::apply_access(
            first,
            sandbox::filesystem_access::read_only,
            true,
            sandbox::registry_mode::reconcile);
        if (first_applied.error)
            fail_error(std::move(*first_applied.error));
        require(first_applied.value->filesystem.filesystem_bound(),
            "apply_access did not bind the selected workspace");

        auto second_applied = sandbox::apply_access(
            second,
            sandbox::filesystem_access::read_write,
            true,
            sandbox::registry_mode::reconcile);
        if (second_applied.error)
            fail_error(std::move(*second_applied.error));
        require(second_applied.value->filesystem.filesystem_bound(),
            "apply_access did not bind the selected workspace");

        auto skipped_result = sandbox::apply_access(
            first,
            sandbox::filesystem_access::read_only,
            false,
            sandbox::registry_mode::refresh);
        if (skipped_result.error)
            fail_error(std::move(*skipped_result.error));
        require(skipped_result.value->filesystem.filesystem_bound(),
            "apply_access(false) did not reuse workspace access");

#ifdef _WIN32
        auto identity = sandbox::detail::filesystem::windows::derive_capability_identity(
            std::filesystem::canonical(first),
            sandbox::filesystem_access::read_only);
        if (identity.error)
            fail_error(std::move(*identity.error));

        const std::wstring mutex_name =
            L"Local\\Sandbox.FilesystemAcl.Capability." + identity.value->sid_string;
        HANDLE ready = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        require(ready != nullptr, "failed to create reuse-lock ready event");
        HANDLE release = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        require(release != nullptr, "failed to create reuse-lock release event");

        std::thread owner([&]
        {
            HANDLE mutex = CreateMutexW(nullptr, FALSE, mutex_name.c_str());
            if (mutex == nullptr)
            {
                SetEvent(ready);
                return;
            }
            const DWORD wait = WaitForSingleObject(mutex, INFINITE);
            SetEvent(ready);
            if (wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED)
            {
                WaitForSingleObject(release, INFINITE);
                ReleaseMutex(mutex);
            }
            CloseHandle(mutex);
        });

        require(WaitForSingleObject(ready, 2000) == WAIT_OBJECT_0,
            "reuse-lock owner did not become ready");
        auto reused_while_locked = sandbox::apply_access(
            first,
            sandbox::filesystem_access::read_only,
            false,
            sandbox::registry_mode::refresh);
        SetEvent(release);
        owner.join();
        CloseHandle(release);
        CloseHandle(ready);
        if (reused_while_locked.error)
            fail_error(std::move(*reused_while_locked.error));
        require(reused_while_locked.value->filesystem.filesystem_bound(),
            "apply_access(false) touched the ACL lock instead of reusing access");
#endif

        auto second_reused = sandbox::apply_access(
            second,
            sandbox::filesystem_access::read_write,
            false,
            sandbox::registry_mode::refresh);
        if (second_reused.error)
            fail_error(std::move(*second_reused.error));

        sandbox::config merged;
        auto merged_first = merged.merge(std::move(skipped_result.value->filesystem));
        if (merged_first.error)
            fail_error(std::move(*merged_first.error));
        auto merged_second = merged.merge(std::move(second_reused.value->filesystem));
        if (merged_second.error)
            fail_error(std::move(*merged_second.error));
        require(merged.filesystem_bound(),
            "merged reused filesystem config was not fully bound");
        require(merged.requests(first, sandbox::filesystem_access::read_only)
                && merged.requests(second, sandbox::filesystem_access::read_write),
            "merged reused filesystem config lost a permission");

        auto missing = sandbox::apply_access(
            second,
            sandbox::filesystem_access::none,
            true,
            sandbox::registry_mode::reconcile);
        require(!missing.error && missing.value->filesystem.filesystem_bound(),
            "apply_access none did not produce an empty filesystem config");

        released(sandbox::detail::filesystem::release_permissions(first));
        released(sandbox::detail::filesystem::release_permissions(second));
    }

    void run(const std::filesystem::path& root)
    {
        apply_access_cases(root);

        const auto tree = root / "tree";
        const auto nested = tree / "nested";
        const auto child = nested / "child.txt";
        std::error_code fs_error;
        std::filesystem::create_directories(nested, fs_error);
        if (fs_error)
            fail_error(sandbox::detail::make_system_error("create_directories", fs_error, nested));
        write_fixture(tree / "file.txt");
        write_fixture(child);

        const sandbox::registry_request request{
            tree,
            sandbox::filesystem_access::read_only,
        };
        const auto first = sandbox::registry(request, sandbox::registry_mode::reconcile);
        const auto& first_permission = success(first);
        require(first_permission.path == std::filesystem::canonical(tree),
            "registry canonical path changed");
        require(!first_permission.capability_name.empty(), "capability identity is empty");
        require(first_permission.resource != nullptr, "registry resource missing");
#ifdef _WIN32
        require(!first_permission.sid.empty(), "Windows capability SID is empty");
        require(first_permission.updated_objects == 4,
            "initial Windows reconcile did not update the full tree");
#else
        require(first_permission.updated_objects == 0,
            "Linux registry unexpectedly mutated host ACLs");
#endif

        const auto second = sandbox::registry(request, sandbox::registry_mode::reconcile);
        const auto& second_permission = success(second);
        require(second_permission.capability_name == first_permission.capability_name,
            "reconcile changed deterministic identity");
#ifdef _WIN32
        require(second_permission.updated_objects == 0,
            "exact Windows tree was rewritten by reconcile");
#endif

        const auto refreshed = sandbox::registry(request, sandbox::registry_mode::refresh);
        const auto& refreshed_permission = success(refreshed);
        require(refreshed_permission.capability_name == first_permission.capability_name,
            "refresh changed deterministic identity");
#ifdef _WIN32
        require(refreshed_permission.updated_objects == 4,
            "Windows refresh did not apply the full tree");
#endif

        const auto regular_file = tree / "file.txt";
        for (const auto mode : {
                 sandbox::registry_mode::refresh,
                 sandbox::registry_mode::reconcile})
        {
            const auto file_result = sandbox::registry(
                {regular_file, sandbox::filesystem_access::read_only}, mode);
            require(!file_result.registered.has_value()
                    && file_result.path_errors.size() == 1,
                "regular-file registry root was accepted");
            require(file_result.path_errors.front().error.type == "unsupported_path",
                "regular-file rejection type changed");
        }

        const auto invalid = sandbox::registry(
            request,
            static_cast<sandbox::registry_mode>(255));
        require(invalid.final_error.has_value()
                && invalid.final_error->type == "invalid_argument",
            "invalid registry mode was accepted");

        const auto no_access = sandbox::registry(
            {tree, sandbox::filesystem_access::none},
            sandbox::registry_mode::reconcile);
        require(no_access.final_error.has_value()
                && no_access.final_error->type == "invalid_argument",
            "registry accepted filesystem_access::none");

        const auto missing = root / "missing";
        const auto missing_result = sandbox::registry(
            {missing, sandbox::filesystem_access::read_only},
            sandbox::registry_mode::reconcile);
        require(!missing_result.registered.has_value()
                && missing_result.path_errors.size() == 1,
            "missing path failure lost");
        const auto encoded = sandbox::serialize_error(
            missing_result.path_errors.front().error);
        require(encoded.value.has_value() && !encoded.error
                && encoded.value->size() == 6,
            "registry Error schema changed");

        const auto outside = root / "outside.txt";
        write_fixture(outside);
        std::filesystem::create_hard_link(outside, tree / "linked.txt", fs_error);
        if (fs_error)
            fail_error(sandbox::detail::make_system_error("create_hard_link", fs_error, outside));
        for (const auto mode : {
                 sandbox::registry_mode::refresh,
                 sandbox::registry_mode::reconcile})
        {
            const auto links = sandbox::registry(request, mode);
            require(links.registered.has_value() && links.path_errors.size() == 1,
                "nested hard link invalidated registration");
            require(links.path_errors.front().path == tree / "linked.txt"
                    && links.path_errors.front().error.type == "unsupported_path"
                    && links.path_errors.front().error.data.front().at("reason") == "hard_link",
                "hard-link rejection lost its path/reason");
        }
        std::filesystem::remove(tree / "linked.txt", fs_error);
        std::filesystem::remove(outside, fs_error);

        const auto destination = root / "link-destination";
        std::filesystem::create_directories(destination / "nested", fs_error);
        if (fs_error)
            fail_error(sandbox::detail::make_system_error("create_directories", fs_error, destination));
        write_fixture(destination / "target.txt");

        require_success(sandbox_test::directory_link(destination, tree / "directory-link"));
        require_success(sandbox_test::directory_link(destination, root / "root-link"));
        for (const auto mode : {
                 sandbox::registry_mode::refresh,
                 sandbox::registry_mode::reconcile})
        {
            verify_link_error(
                sandbox::registry({root / "root-link", sandbox::filesystem_access::read_only}, mode),
                root / "root-link",
                true);
            verify_link_error(
                sandbox::registry({tree, sandbox::filesystem_access::read_only}, mode),
                tree / "directory-link",
                false);
        }

        std::filesystem::remove(root / "root-link", fs_error);
        std::filesystem::remove(tree / "directory-link", fs_error);

        for (const auto& target : {destination / "target.txt", root / "missing-target"})
        {
            const auto link = tree / "file-link";
            auto linked = sandbox_test::file_link(target, link);
            if (linked.error)
                fail_error(std::move(*linked.error));
            if (*linked.value)
            {
                for (const auto mode : {
                         sandbox::registry_mode::refresh,
                         sandbox::registry_mode::reconcile})
                {
                    verify_link_error(sandbox::registry(request, mode), link, false);
                    verify_link_error(
                        sandbox::registry({link, sandbox::filesystem_access::read_only}, mode),
                        link,
                        true);
                }
                std::filesystem::remove(link, fs_error);
            }
        }

        released(sandbox::detail::filesystem::release_permissions(tree));
        const auto restored = sandbox::registry(request, sandbox::registry_mode::reconcile);
        require(success(restored).capability_name == first_permission.capability_name,
            "reconcile could not re-establish released access");
    }
}

int main()
{
    const auto root = std::filesystem::current_path()
        / ("sandbox-native-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()));

    run(root);

    std::error_code cleanup_error;
    std::filesystem::remove_all(root, cleanup_error);
    if (cleanup_error)
        fail_error(sandbox::detail::make_system_error("remove_fixture", cleanup_error, root));

    std::cout << "native sandbox registry tests passed\n";
    return 0;
}
