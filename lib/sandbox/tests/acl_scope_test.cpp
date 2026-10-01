#include <registry.h>

#include "window/acl_update.h"
#include "window/error.h"
#include "window/identity.h"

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

    void require(bool condition, const char* message)
    {
        if (!condition)
            sandbox::detail::throw_error(sandbox::detail::make_error(
                "acl_scope_test", "assertion_error", message));
    }

    std::vector<BYTE> descriptor(const std::filesystem::path& path)
    {
        DWORD size = 0;
        if (!GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, nullptr, 0, &size))
        {
            const DWORD code = GetLastError();
            if (code != ERROR_INSUFFICIENT_BUFFER)
                windows::throw_win32("GetFileSecurityW(size)", code, path);
        }
        require(size != 0, "security descriptor size is zero");
        std::vector<BYTE> bytes(size);
        if (!GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, bytes.data(), size, &size))
            windows::throw_win32("GetFileSecurityW", GetLastError(), path);
        return bytes;
    }

    PACL dacl(std::vector<BYTE>& bytes)
    {
        BOOL present = FALSE;
        BOOL defaulted = FALSE;
        PACL acl = nullptr;
        if (!GetSecurityDescriptorDacl(bytes.data(), &present, &acl, &defaulted))
            windows::throw_win32("GetSecurityDescriptorDacl", GetLastError());
        require(present && acl != nullptr, "test fixture has no DACL");
        return acl;
    }

    void* ace_at(PACL acl, DWORD index)
    {
        void* ace = nullptr;
        if (!GetAce(acl, index, &ace))
            windows::throw_win32("GetAce", GetLastError());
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
            windows::throw_win32("GetSecurityDescriptorControl", GetLastError(), path);
        require((control & SE_DACL_PROTECTED) == 0, "DACL inheritance was disabled");
    }

    std::vector<BYTE> copy_acl(PACL original, DWORD extra_size)
    {
        std::vector<BYTE> bytes(original->AclSize + extra_size);
        auto* copy = reinterpret_cast<PACL>(bytes.data());
        if (!InitializeAcl(copy, static_cast<DWORD>(bytes.size()), ACL_REVISION_DS))
            windows::throw_win32("InitializeAcl", GetLastError());
        for (DWORD index = 0; index < original->AceCount; ++index)
        {
            void* raw = ace_at(original, index);
            if (!AddAce(copy, ACL_REVISION_DS, MAXDWORD, raw, static_cast<ACE_HEADER*>(raw)->AceSize))
                windows::throw_win32("AddAce", GetLastError());
        }
        return bytes;
    }

    void write_fixture(const std::filesystem::path& path)
    {
        errno = 0;
        std::ofstream file(path, std::ios::binary);
        if (!file)
            sandbox::detail::throw_error(sandbox::detail::make_system_error(
                "open_test_fixture", {errno, std::generic_category()}, path));
        file << "sandbox ACL fixture";
        file.close();
        if (!file)
            sandbox::detail::throw_error(sandbox::detail::make_system_error(
                "write_test_fixture", {errno, std::generic_category()}, path));
    }

    void require_registration(const sandbox::registry_result& result)
    {
        if (result.final_error)
            sandbox::detail::throw_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            sandbox::detail::throw_error(sandbox::Error(result.path_errors.front().error));
        require(result.permissions.size() == 1, "file registration failed");
    }

    void require_release(const sandbox::release_result& result)
    {
        if (result.final_error)
            sandbox::detail::throw_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty())
            sandbox::detail::throw_error(sandbox::Error(result.path_errors.front().error));
    }

    void run_fixture(const std::filesystem::path& root)
    {
        const auto runtime_file = root / "runtime" / "tool.exe";
        const auto unrelated = root / "unrelated" / "probe.txt";
        std::filesystem::create_directories(runtime_file.parent_path());
        std::filesystem::create_directories(unrelated.parent_path());
        write_fixture(runtime_file);
        write_fixture(unrelated);

        auto marker = windows::derive_capability_identity(root, sandbox::permission::read_only);
        auto root_descriptor = descriptor(root);
        auto root_acl = copy_acl(dacl(root_descriptor),
            sizeof(ACCESS_ALLOWED_ACE) + GetLengthSid(marker.sid()));
        auto* inherited = reinterpret_cast<PACL>(root_acl.data());
        if (!AddAccessAllowedAceEx(inherited, ACL_REVISION_DS,
                OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE,
                FILE_GENERIC_READ | FILE_GENERIC_EXECUTE, marker.sid()))
            windows::throw_win32("AddAccessAllowedAceEx", GetLastError(), root);
        // Add an inheritable marker only to the ancestor. Existing siblings
        // stay stale; a later named update would propagate the marker to them.
        if (auto error = windows::update_dacl(root, inherited, windows::acl_update_scope::object_only))
            sandbox::detail::throw_error(std::move(*error));
        require(contains_sid(root, marker.sid()), "fixture marker was not granted");
        require(!contains_sid(unrelated, marker.sid()), "object-only update propagated to an existing child");
        require_unprotected(root);
        require_unprotected(unrelated);
        const auto before = acl_snapshot(unrelated);

        // Prove the fixture detects the old ancestor-update behavior, then
        // restore only the sibling so registration and release can be checked.
        auto stale_descriptor = descriptor(unrelated);
        if (auto error = windows::update_dacl(root, inherited, windows::acl_update_scope::tree))
            sandbox::detail::throw_error(std::move(*error));
        require(contains_sid(unrelated, marker.sid()), "named update control did not propagate");
        if (!SetFileSecurityW(unrelated.c_str(), DACL_SECURITY_INFORMATION, stale_descriptor.data()))
            windows::throw_win32("SetFileSecurityW(fixture)", GetLastError(), unrelated);
        require(acl_snapshot(unrelated) == before, "could not restore the stale sibling fixture");
        const auto ancestor_before = acl_snapshot(root);

        for (const auto access : {sandbox::permission::read_only, sandbox::permission::read_write})
        {
            const auto registered = sandbox::registry({{runtime_file, access}}, true);
            require_registration(registered);
            require(acl_snapshot(unrelated) == before, "file registration propagated ancestor ACLs");
            require_unprotected(root);
            auto file_identity = windows::derive_capability_identity(runtime_file, access);
            require(contains_sid(runtime_file, file_identity.sid()), "file access was not granted");
            require(contains_sid(runtime_file.parent_path(), file_identity.sid()), "parent access was not granted");
            require(acl_snapshot(root) == ancestor_before, "file registration modified a higher ancestor");
            require(!contains_sid(root, file_identity.sid()), "file capability was granted to a higher ancestor");
            require(!contains_sid(unrelated, file_identity.sid()), "file capability leaked to a sibling");

            require_registration(sandbox::registry({{runtime_file, access}}, false));
            require_registration(sandbox::registry({{runtime_file, access}}, true));
            require(acl_snapshot(unrelated) == before, "refresh/reuse changed unrelated ACLs");
            require(acl_snapshot(root) == ancestor_before, "refresh/reuse modified a higher ancestor");
            require_release(sandbox::release(runtime_file));
            require(!contains_sid(runtime_file.parent_path(), file_identity.sid()), "release left ancestor access behind");
            require(acl_snapshot(unrelated) == before, "file release propagated ancestor ACLs");
            require(acl_snapshot(root) == ancestor_before, "file release modified a higher ancestor");
            require_unprotected(root);
            require_unprotected(unrelated);
        }

        const auto future = root / "future.txt";
        write_fixture(future);
        require(contains_sid(future, marker.sid()), "future children lost normal ACL inheritance");
        auto error = windows::update_dacl(root / "missing" / "directory",
            inherited, windows::acl_update_scope::object_only);
        require(error.has_value(), "missing ACL target returned success");
        require(error->source == "sandbox" && error->type == "system_error", "native failure contract changed");
        require(error->data.front().at("api") == "GetFileSecurityW", "native API name was lost");
        require(error->data.front().at("code") == ERROR_PATH_NOT_FOUND, "native error code was lost");
        require(error->data.front().at("path") == sandbox::detail::error_path_text(root / "missing" / "directory"),
            "native error path was lost");
    }
}

int main()
{
    std::filesystem::path root;
    std::optional<sandbox::Error> failure;
    try
    {
        const auto stamp = std::chrono::steady_clock::now().time_since_epoch().count();
        root = std::filesystem::current_path() / ("sandbox-acl-scope-" + std::to_string(stamp));
        std::filesystem::create_directories(root);
        const int code = _wputenv_s(L"HOMEGROWPH_SANDBOX_REGISTRY_STATE", (root / "registry.state").c_str());
        if (code != 0)
            sandbox::detail::throw_error(sandbox::detail::make_system_error(
                "_wputenv_s", {code, std::generic_category()}));
        run_fixture(root);
    }
    catch (...)
    {
        failure = sandbox::detail::capture_exception("acl_scope_test", std::current_exception());
    }

    // Keep cleanup scoped to the unique fixture and its isolated registry.
    if (!root.empty())
    {
        try
        {
            std::error_code code;
            const auto file = root / "runtime" / "tool.exe";
            if (std::filesystem::exists(file, code))
                require_release(sandbox::release(file));
            if (code)
                sandbox::detail::throw_error(sandbox::detail::make_system_error("exists", code, file));
            std::filesystem::remove_all(root, code);
            if (code)
                sandbox::detail::throw_error(sandbox::detail::make_system_error("remove_all", code, root));
        }
        catch (...)
        {
            auto cleanup = sandbox::detail::capture_exception("acl_scope_cleanup", std::current_exception());
            if (failure)
                failure->causes.push_back(std::move(cleanup));
            else
                failure = std::move(cleanup);
        }
    }
    if (failure)
    {
        std::cerr << nlohmann::json(*failure).dump() << '\n';
        return 1;
    }
    std::cout << "sandbox ACL scope tests passed\n";
    return 0;
}
