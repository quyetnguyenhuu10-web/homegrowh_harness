#include <registry.h>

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
                "directory_scope_test", "assertion_error", message));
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
        require(result.permissions.size() == 1, "directory registration failed");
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
        const auto directory = root / "runtime";
        const auto file = directory / "tool.exe";
        const auto unrelated = root / "unrelated" / "probe.txt";
        std::filesystem::create_directories(directory);
        std::filesystem::create_directories(unrelated.parent_path());
        write_fixture(file);
        write_fixture(unrelated);
        const auto ancestor_before = acl_snapshot(root);
        const auto sibling_before = acl_snapshot(unrelated);
        const auto file_before = acl_snapshot(file);
        for (const bool refresh : {true, false})
        {
            const auto rejected = sandbox::registry({{file, sandbox::permission::read_only}}, refresh);
            require(rejected.permissions.empty(), "file root received a capability");
            require(rejected.path_errors.size() == 1, "file root rejection was lost");
            const auto& error = rejected.path_errors.front().error;
            require(error.type == "unsupported_path", "file root rejection type changed");
            require(error.data.front().at("reason") == "not_directory", "file rejection reason changed");
            require(acl_snapshot(file) == file_before, "file rejection changed the file ACL");
            require(acl_snapshot(root) == ancestor_before, "file rejection changed an ancestor ACL");
        }
        for (const auto access : {sandbox::permission::read_only, sandbox::permission::read_write})
        {
            auto identity = windows::derive_capability_identity(directory, access);
            require_registration(sandbox::registry({{directory, access}}, true));
            require_unprotected(directory);
            require(contains_sid(directory, identity.sid()), "directory capability was not granted");
            require(contains_sid(file, identity.sid()), "directory permission did not reach its child");
            require(acl_snapshot(root) == ancestor_before, "directory registration modified its parent");
            require(acl_snapshot(unrelated) == sibling_before, "directory registration modified a sibling");
            require_registration(sandbox::registry({{directory, access}}, false));
            require_registration(sandbox::registry({{directory, access}}, true));
            const auto future = directory / "future.txt";
            write_fixture(future);
            require(contains_sid(future, identity.sid()), "future file lost directory inheritance");
            require_release(sandbox::release(directory));
            require_unprotected(directory);
            require(!contains_sid(file, identity.sid()), "release left a child capability behind");
            require(!contains_sid(future, identity.sid()), "release left future-child permissions behind");
            require(acl_snapshot(root) == ancestor_before, "release modified its parent");
            require(acl_snapshot(unrelated) == sibling_before, "release modified a sibling");
        }
    }
}

int main()
{
    std::filesystem::path root;
    std::optional<sandbox::Error> failure;
    try
    {
        const auto stamp = std::chrono::steady_clock::now().time_since_epoch().count();
        root = std::filesystem::current_path() / ("sandbox-directory-scope-" + std::to_string(stamp));
        std::filesystem::create_directories(root);
        const int code = _wputenv_s(L"HOMEGROWPH_SANDBOX_REGISTRY_STATE", (root / "registry.state").c_str());
        if (code != 0)
            sandbox::detail::throw_error(sandbox::detail::make_system_error(
                "_wputenv_s", {code, std::generic_category()}));
        run_fixture(root);
    }
    catch (...)
    {
        failure = sandbox::detail::capture_exception("directory_scope_test", std::current_exception());
    }

    // Keep cleanup scoped to the unique fixture and its isolated registry.
    if (!root.empty())
    {
        try
        {
            std::error_code code;
            const auto file = root / "runtime";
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
            auto cleanup = sandbox::detail::capture_exception("directory_scope_cleanup", std::current_exception());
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

