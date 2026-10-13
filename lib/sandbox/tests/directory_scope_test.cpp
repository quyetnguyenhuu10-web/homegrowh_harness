#include "access/registry.h"
#include "access/filesystem_access.h"
#include "error/error_schema.h"

#include "windows/access/error.h"
#include "windows/access/identity.h"
#include "windows/access/acl.h"
#include "windows/access/ancestor_paths.h"

#include <algorithm>
#include <chrono>
#include <cerrno>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <vector>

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
                "directory_scope_test",
                "assertion_error",
                message));
        }
    }

    std::vector<BYTE> descriptor(const std::filesystem::path& path)
    {
        DWORD size = 0;
        if (!GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, nullptr, 0, &size))
        {
            const DWORD code = GetLastError();
            if (code != ERROR_INSUFFICIENT_BUFFER)
                fail_error(windows::win32_error("GetFileSecurityW(size)", code, path));
        }
        require(size != 0, "security descriptor size is zero");
        std::vector<BYTE> bytes(size);
        if (!GetFileSecurityW(
                path.c_str(),
                DACL_SECURITY_INFORMATION,
                bytes.data(),
                size,
                &size))
        {
            fail_error(windows::win32_error(
                "GetFileSecurityW", GetLastError(), path));
        }
        return bytes;
    }

    PACL dacl(std::vector<BYTE>& bytes)
    {
        BOOL present = FALSE;
        BOOL defaulted = FALSE;
        PACL acl = nullptr;
        if (!GetSecurityDescriptorDacl(bytes.data(), &present, &acl, &defaulted))
            fail_error(windows::win32_error("GetSecurityDescriptorDacl", GetLastError()));
        require(present && acl != nullptr, "test fixture has no DACL");
        return acl;
    }

    void* ace_at(PACL acl, DWORD index)
    {
        void* ace = nullptr;
        if (!GetAce(acl, index, &ace))
            fail_error(windows::win32_error("GetAce", GetLastError()));
        return ace;
    }

    bool matches_sid(void* raw, PSID sid)
    {
        const auto* header = static_cast<const ACE_HEADER*>(raw);
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE
            && header->AceType != ACCESS_DENIED_ACE_TYPE)
            return false;
        auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
        return EqualSid(reinterpret_cast<PSID>(&ace->SidStart), sid) != FALSE;
    }

    bool contains_sid(const std::filesystem::path& path, PSID sid)
    {
        auto bytes = descriptor(path);
        PACL acl = dacl(bytes);
        for (DWORD index = 0; index < acl->AceCount; ++index)
        {
            if (matches_sid(ace_at(acl, index), sid))
                return true;
        }
        return false;
    }

    std::vector<BYTE> acl_snapshot(const std::filesystem::path& path)
    {
        auto bytes = descriptor(path);
        PACL acl = dacl(bytes);
        std::vector<BYTE> entries;
        for (DWORD index = 0; index < acl->AceCount; ++index)
        {
            auto* raw = static_cast<BYTE*>(ace_at(acl, index));
            const auto* header = reinterpret_cast<const ACE_HEADER*>(raw);
            entries.insert(entries.end(), raw, raw + header->AceSize);
        }
        return entries;
    }

    void require_unprotected(const std::filesystem::path& path)
    {
        auto bytes = descriptor(path);
        SECURITY_DESCRIPTOR_CONTROL control = 0;
        DWORD revision = 0;
        if (!GetSecurityDescriptorControl(bytes.data(), &control, &revision))
        {
            fail_error(windows::win32_error(
                "GetSecurityDescriptorControl", GetLastError(), path));
        }
        require((control & SE_DACL_PROTECTED) == 0, "DACL inheritance was disabled");
    }

    void write_fixture(const std::filesystem::path& path)
    {
        errno = 0;
        std::ofstream file(path, std::ios::binary);
        if (!file)
        {
            fail_error(sandbox::detail::make_system_error(
                "open_test_fixture",
                {errno, std::generic_category()},
                path));
        }
        file << "sandbox ACL fixture";
        file.close();
        if (!file)
        {
            fail_error(sandbox::detail::make_system_error(
                "write_test_fixture",
                {errno, std::generic_category()},
                path));
        }
    }

    const sandbox::registered_permission& require_registration(
        const sandbox::registry_result& result)
    {
        if (result.final_error)
            fail_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            fail_error(sandbox::Error(result.path_errors.front().error));
        require(result.registered.has_value(), "directory registration failed");
        return *result.registered;
    }

    void require_release(const sandbox::detail::release_result& result)
    {
        if (result.final_error)
            fail_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            fail_error(sandbox::Error(result.path_errors.front().error));
    }

    windows::capability_identity identity(
        const std::filesystem::path& directory,
        sandbox::filesystem_access access)
    {
        auto result = windows::derive_capability_identity(directory, access);
        if (result.error)
            fail_error(std::move(*result.error));
        return std::move(*result.value);
    }

    void run_fixture(const std::filesystem::path& root)
    {
        const auto directory = root / "runtime";
        const auto file = directory / "tool.exe";
        const auto unrelated = root / "unrelated" / "probe.txt";

        std::error_code fs_error;
        std::filesystem::create_directories(directory, fs_error);
        if (fs_error)
            fail_error(sandbox::detail::make_system_error("create_directories", fs_error, directory));
        std::filesystem::create_directories(unrelated.parent_path(), fs_error);
        if (fs_error)
            fail_error(sandbox::detail::make_system_error(
                "create_directories", fs_error, unrelated.parent_path()));

        write_fixture(file);
        write_fixture(unrelated);
        const auto ancestor_before = acl_snapshot(root);
        const auto sibling_before = acl_snapshot(unrelated);
        const auto file_before = acl_snapshot(file);

        for (const auto mode : {
                 sandbox::registry_mode::refresh,
                 sandbox::registry_mode::reconcile})
        {
            const auto rejected = sandbox::registry(
                {file, sandbox::filesystem_access::read_only}, mode);
            require(!rejected.registered.has_value(), "file root received a capability");
            require(rejected.path_errors.size() == 1, "file root rejection was lost");
            const auto& error = rejected.path_errors.front().error;
            require(error.type == "unsupported_path", "file root rejection type changed");
            require(error.data.front().at("reason") == "not_directory",
                "file rejection reason changed");
            require(acl_snapshot(file) == file_before,
                "file rejection changed the file ACL");
            require(acl_snapshot(root) == ancestor_before,
                "file rejection changed an ancestor ACL");
        }

        for (const auto access : {
                 sandbox::filesystem_access::read_only,
                 sandbox::filesystem_access::read_write})
        {
            auto capability = identity(directory, access);
            require_registration(sandbox::registry(
                {directory, access}, sandbox::registry_mode::refresh));
            require_unprotected(directory);
            require(contains_sid(directory, capability.sid()),
                "directory capability was not granted");
            require(contains_sid(file, capability.sid()),
                "directory permission did not reach its child");
            require(acl_snapshot(root) == ancestor_before,
                "directory registration modified its parent");
            require(acl_snapshot(unrelated) == sibling_before,
                "directory registration modified a sibling");

            require_registration(sandbox::registry(
                {directory, access}, sandbox::registry_mode::reconcile));
            require_registration(sandbox::registry(
                {directory, access}, sandbox::registry_mode::refresh));

            const auto future = directory / "future.txt";
            write_fixture(future);
            require(contains_sid(future, capability.sid()),
                "future file lost directory inheritance");

            require_release(sandbox::detail::filesystem::release_permissions(directory));
            require_unprotected(directory);
            require(!contains_sid(file, capability.sid()),
                "release left a child capability behind");
            require(!contains_sid(future, capability.sid()),
                "release left future-child permissions behind");
            require(acl_snapshot(root) == ancestor_before,
                "release modified its parent");
            require(acl_snapshot(unrelated) == sibling_before,
                "release modified a sibling");
        }

        // The new ancestor-only capability is *explicit* and never inherited.
        // Exercise it inside an isolated fixture: never mutate volume-root
        // ACLs (C:\ or D:\) from a test.
        const auto pass = root / "pass";
        const auto allowed = pass / "allowed";
        const auto sibling = pass / "sibling";
        std::filesystem::create_directories(allowed);
        std::filesystem::create_directories(sibling);
        const auto secret = sibling / "private.txt";
        write_fixture(secret);
        const auto pass_before = acl_snapshot(pass);
        const auto allowed_before = acl_snapshot(allowed);
        const auto pass_sibling_before = acl_snapshot(sibling);
        const auto secret_before = acl_snapshot(secret);
        auto capability = identity(allowed, sandbox::filesystem_access::read_write);

        const auto parents = windows::ancestor_paths(allowed);
        require(parents.size() >= 2 && parents.back() == pass
            && std::find(parents.begin(), parents.end(), root) != parents.end(),
            "ancestor list must include fixture ancestors but not volume root");
        for (const auto& ancestor : parents)
            require(ancestor != ancestor.root_path(),
                "volume root must never receive an ancestor ACL write");
        const auto shallow = allowed.root_path() / "workspace";
        require(windows::ancestor_paths(shallow).empty(),
            "workspace immediately under drive root must not modify the drive ACL");
        for (const auto mode : {sandbox::registry_mode::refresh,
                                sandbox::registry_mode::reconcile})
        {
            const auto set = windows::apply_traverse_acl(pass, capability.sid(), mode);
            if (set.error) fail_error(std::move(*set.error));
            require(contains_sid(pass, capability.sid()), "ancestor traverse ACE missing");
            auto bytes = descriptor(pass);
            PACL access_list = dacl(bytes);
            unsigned int count = 0;
            for (DWORD i = 0; i < access_list->AceCount; ++i)
            {
                auto* raw = ace_at(access_list, i);
                if (!matches_sid(raw, capability.sid())) continue;
                const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
                require(ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE,
                    "ancestor must have a basic allow ACE");
                require(ace->Mask == FILE_TRAVERSE,
                    "ancestor ACE must grant FILE_TRAVERSE only");
                require((ace->Header.AceFlags & (CONTAINER_INHERIT_ACE
                    | OBJECT_INHERIT_ACE | INHERIT_ONLY_ACE)) == 0,
                    "ancestor traversal must not inherit into children");
                ++count;
            }
            require(count == 1, "ancestor must have exactly one capability ACE");
            require(!contains_sid(allowed, capability.sid())
                && !contains_sid(sibling, capability.sid())
                && !contains_sid(secret, capability.sid()),
                "ancestor traversal leaked into descendant ACLs");
            require(acl_snapshot(allowed) == allowed_before
                && acl_snapshot(sibling) == pass_sibling_before
                && acl_snapshot(secret) == secret_before,
                "ancestor traversal modified unrelated objects");
            auto exact = windows::compatible_traverse_acl(pass, capability.sid());
            require(exact.value && *exact.value,
                "ancestor traversal ACL could not be reconciled");
        }
        const auto revoked = windows::revoke_acl(pass, capability.sid());
        if (revoked.error) fail_error(std::move(*revoked.error));
        require(acl_snapshot(pass) == pass_before, "ancestor revoke did not restore original ACL");
    }
}

int main()
{
    const auto stamp = std::chrono::steady_clock::now().time_since_epoch().count();
    const auto root = std::filesystem::current_path()
        / ("sandbox-directory-scope-" + std::to_string(stamp));

    std::error_code fs_error;
    std::filesystem::create_directories(root, fs_error);
    if (fs_error)
        fail_error(sandbox::detail::make_system_error("create_directories", fs_error, root));

    run_fixture(root);

    const auto runtime = root / "runtime";
    if (std::filesystem::exists(runtime, fs_error))
        require_release(sandbox::detail::filesystem::release_permissions(runtime));
    if (fs_error)
        fail_error(sandbox::detail::make_system_error("exists", fs_error, runtime));

    std::filesystem::remove_all(root, fs_error);
    if (fs_error)
        fail_error(sandbox::detail::make_system_error("remove_all", fs_error, root));

    std::cout << "sandbox ACL scope tests passed\n";
    return 0;
}
