#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "acl.h"

#include "error.h"
#include "dacl.h"

#include <Aclapi.h>
#include <sddl.h>

#include <memory>
#include <stdexcept>
#include <system_error>

namespace sandbox::detail::filesystem::windows
{
    namespace
    {
        struct local_free_deleter
        {
            void operator()(void* pointer) const noexcept
            {
                if (pointer != nullptr)
                    LocalFree(pointer);
            }
        };

        using local_memory = std::unique_ptr<void, local_free_deleter>;

        ACCESS_MASK access_mask(permission access, bool directory)
        {
            switch (access)
            {
            case permission::read_only:
                return FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
            case permission::read_write:
                return FILE_GENERIC_READ
                    | FILE_GENERIC_WRITE
                    | FILE_GENERIC_EXECUTE
                    | DELETE
                    | WRITE_DAC
                    | (directory ? FILE_DELETE_CHILD : 0);
            }
            sandbox::detail::throw_error(
                sandbox::detail::make_error(
                    "access_mask",
                    "invalid_argument",
                    "unknown sandbox permission"));
        }

        ACCESS_MASK forbidden_access_mask(permission access)
        {
            switch (access)
            {
            case permission::read_only:
                return FILE_WRITE_DATA
                    | FILE_APPEND_DATA
                    | FILE_WRITE_EA
                    | FILE_WRITE_ATTRIBUTES
                    | DELETE
                    | FILE_DELETE_CHILD
                    | WRITE_DAC
                    | WRITE_OWNER;
            case permission::read_write:
                return WRITE_OWNER;
            }
            sandbox::detail::throw_error(
                sandbox::detail::make_error(
                    "forbidden_access_mask",
                    "invalid_argument",
                    "unknown sandbox permission"));
        }

        void append_win32_error(
            std::vector<registry_path_error>& path_errors,
            const std::filesystem::path& path,
            std::string_view operation,
            DWORD error)
        {
            path_errors.push_back({
                path,
                sandbox::detail::make_native_error(
                    std::string(operation),
                    error,
                    path),
            });
        }

        void append_path_error(
            std::vector<registry_path_error>& path_errors,
            const std::filesystem::path& path,
            std::string operation,
            std::string type,
            std::string message,
            nlohmann::json data = nlohmann::json::object())
        {
            data["path"] = sandbox::detail::error_path_text(path);
            path_errors.push_back({
                path,
                sandbox::detail::make_error(
                    std::move(operation),
                    std::move(type),
                    std::move(message),
                    std::move(data)),
            });
        }

        bool contains_capability_sid(
            const std::filesystem::path& path,
            PACL dacl,
            PSID sid)
        {
            if (dacl == nullptr)
                return false;

            for (DWORD index = 0; index < dacl->AceCount; ++index)
            {
                void* raw_ace = nullptr;
                if (!GetAce(dacl, index, &raw_ace))
                    throw_win32("GetAce", GetLastError(), path);

                auto* header = static_cast<ACE_HEADER*>(raw_ace);
                if (header->AceType != ACCESS_ALLOWED_ACE_TYPE
                    && header->AceType != ACCESS_DENIED_ACE_TYPE)
                {
                    continue;
                }

                auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw_ace);
                PSID ace_sid = reinterpret_cast<PSID>(&ace->SidStart);
                if (EqualSid(ace_sid, sid))
                    return true;
            }
            return false;
        }

        bool has_capability_sid(
            const std::filesystem::path& path,
            PSID sid)
        {
            PACL dacl = nullptr;
            PSECURITY_DESCRIPTOR descriptor = nullptr;
            const DWORD result = GetNamedSecurityInfoW(
                const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                nullptr,
                nullptr,
                &dacl,
                nullptr,
                &descriptor);
            if (result != ERROR_SUCCESS)
                throw_win32("GetNamedSecurityInfoW", result, path);
            local_memory descriptor_memory(descriptor);
            return contains_capability_sid(path, dacl, sid);
        }

        bool revoke_object_acl(
            const std::filesystem::path& path,
            PSID sid)
        {
            PACL old_dacl = nullptr;
            PSECURITY_DESCRIPTOR descriptor = nullptr;
            const DWORD read_result = GetNamedSecurityInfoW(
                const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                nullptr,
                nullptr,
                &old_dacl,
                nullptr,
                &descriptor);
            if (read_result != ERROR_SUCCESS)
                throw_win32("GetNamedSecurityInfoW", read_result, path);
            local_memory descriptor_memory(descriptor);

            if (!contains_capability_sid(path, old_dacl, sid))
                return false;

            // Include inherited copies from older registrations/future children.
            // Other capability SIDs and all unrelated ACEs retain their bytes.
            auto storage = without_capability_sid(path, old_dacl, sid);
            write_object_dacl(path, reinterpret_cast<PACL>(storage.data()), descriptor);

            if (has_capability_sid(path, sid))
            {
                sandbox::detail::throw_error(
                    sandbox::detail::make_error(
                        "verify_acl_revoke",
                        "acl_verification_error",
                        "sandbox capability ACE remained after revoke",
                        {{"path", sandbox::detail::error_path_text(path)}}));
            }
            return true;
        }

        void apply_acl(
            const std::filesystem::path& path,
            PSID sid,
            ACCESS_MASK mask,
            DWORD inheritance)
        {
            PACL old_dacl = nullptr;
            PSECURITY_DESCRIPTOR descriptor = nullptr;
            const DWORD read_result = GetNamedSecurityInfoW(
                const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                nullptr,
                nullptr,
                &old_dacl,
                nullptr,
                &descriptor);
            if (read_result != ERROR_SUCCESS)
                throw_win32("GetNamedSecurityInfoW", read_result, path);
            local_memory descriptor_memory(descriptor);

            EXPLICIT_ACCESSW entry{};
            entry.grfAccessPermissions = mask;
            entry.grfAccessMode = SET_ACCESS;
            entry.grfInheritance = inheritance;
            entry.Trustee.pMultipleTrustee = nullptr;
            entry.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
            entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            entry.Trustee.ptstrName = static_cast<LPWSTR>(sid);

            PACL updated_dacl = nullptr;
            auto storage = without_capability_sid(path, old_dacl, sid);
            const DWORD acl_result = SetEntriesInAclW(
                1,
                &entry,
                storage.empty() ? nullptr : reinterpret_cast<PACL>(storage.data()),
                &updated_dacl);
            if (acl_result != ERROR_SUCCESS)
                throw_win32("SetEntriesInAclW", acl_result, path);
            local_memory acl_memory(updated_dacl);

            write_object_dacl(path, updated_dacl, descriptor);
        }

        bool reconcile_object_acl(
            const std::filesystem::path& path,
            PSID sid,
            permission access)
        {
            std::error_code error;
            const bool directory = std::filesystem::is_directory(path, error);
            if (error)
            {
                sandbox::detail::throw_error(
                    sandbox::detail::make_system_error(
                        "std::filesystem::is_directory",
                        error,
                        path));
            }

            const ACCESS_MASK mask = access_mask(access, directory);
            if (compatible_acl(path, sid, access, directory))
                return false;

            apply_acl(
                path,
                sid,
                mask,
                directory
                    ? SUB_CONTAINERS_AND_OBJECTS_INHERIT
                    : NO_INHERITANCE);
            if (!compatible_acl(path, sid, access, directory))
            {
                sandbox::detail::throw_error(
                    sandbox::detail::make_error(
                        "verify_acl_update",
                        "acl_verification_error",
                        "sandbox registry ACL verification failed after update",
                        {{"path", sandbox::detail::error_path_text(path)}}));
            }
            return true;
        }
    }

    bool inspect_registry_path(
        const std::filesystem::path& path,
        std::vector<registry_path_error>& path_errors)
    {
        const DWORD attributes = GetFileAttributesW(path.c_str());
        if (attributes == INVALID_FILE_ATTRIBUTES)
        {
            append_win32_error(
                path_errors,
                path,
                "GetFileAttributesW",
                GetLastError());
            return false;
        }

        if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
        {
            append_path_error(
                path_errors,
                path,
                "inspect_registry_path",
                "unsupported_path",
                "reparse points are not supported",
                {
                    {"reason", "reparse_point"},
                    {"code", static_cast<int>(ERROR_NOT_SUPPORTED)},
                    {"category", std::system_category().name()},
                });
            return false;
        }

        const DWORD flags = (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0
            ? FILE_FLAG_BACKUP_SEMANTICS
            : FILE_ATTRIBUTE_NORMAL;
        HANDLE handle = CreateFileW(
            path.c_str(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            flags,
            nullptr);
        if (handle == INVALID_HANDLE_VALUE)
        {
            append_win32_error(
                path_errors,
                path,
                "CreateFileW",
                GetLastError());
            return false;
        }

        BY_HANDLE_FILE_INFORMATION information{};
        if (!GetFileInformationByHandle(handle, &information))
        {
            const DWORD primary_code = GetLastError();
            sandbox::Error primary = sandbox::detail::make_native_error(
                "GetFileInformationByHandle",
                primary_code,
                path);
            if (!CloseHandle(handle))
            {
                sandbox::Error cleanup = sandbox::detail::make_native_error(
                    "CloseHandle",
                    GetLastError(),
                    path);
                path_errors.push_back({
                    path,
                    sandbox::detail::make_error(
                        "inspect_registry_path",
                        "operation_failed",
                        "filesystem inspection and handle cleanup failed",
                        {{"path", sandbox::detail::error_path_text(path)}},
                        {std::move(primary), std::move(cleanup)}),
                });
                return false;
            }
            path_errors.push_back({path, std::move(primary)});
            return false;
        }

        if (!CloseHandle(handle))
        {
            append_win32_error(
                path_errors,
                path,
                "CloseHandle",
                GetLastError());
            return false;
        }

        if ((attributes & FILE_ATTRIBUTE_DIRECTORY) == 0
            && information.nNumberOfLinks > 1)
        {
            append_path_error(
                path_errors,
                path,
                "inspect_registry_path",
                "unsupported_path",
                "hard-linked files are not supported",
                {
                    {"reason", "hard_link"},
                    {"code", static_cast<int>(ERROR_NOT_SUPPORTED)},
                    {"category", std::system_category().name()},
                });
            return false;
        }

        return true;
    }

    bool compatible_acl(
        const std::filesystem::path& path,
        PSID sid,
        permission access,
        bool directory)
    {
        const ACCESS_MASK required_mask = access_mask(access, directory);
        const ACCESS_MASK forbidden_mask = forbidden_access_mask(access);
        PACL dacl = nullptr;
        PSECURITY_DESCRIPTOR descriptor = nullptr;
        const DWORD result = GetNamedSecurityInfoW(
            const_cast<LPWSTR>(path.c_str()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            nullptr,
            nullptr,
            &dacl,
            nullptr,
            &descriptor);
        if (result != ERROR_SUCCESS)
            throw_win32("GetNamedSecurityInfoW", result, path);
        local_memory descriptor_memory(descriptor);

        if (dacl == nullptr)
            return false;

        bool compatible_allow = false;
        for (DWORD index = 0; index < dacl->AceCount; ++index)
        {
            void* raw_ace = nullptr;
            if (!GetAce(dacl, index, &raw_ace))
                throw_win32("GetAce", GetLastError(), path);

            auto* header = static_cast<ACE_HEADER*>(raw_ace);
            if (header->AceType != ACCESS_ALLOWED_ACE_TYPE
                && header->AceType != ACCESS_DENIED_ACE_TYPE)
            {
                continue;
            }

            auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw_ace);
            PSID ace_sid = reinterpret_cast<PSID>(&ace->SidStart);
            if (!EqualSid(ace_sid, sid))
                continue;

            if (header->AceType == ACCESS_DENIED_ACE_TYPE
                && (ace->Mask & required_mask) != 0)
            {
                return false;
            }

            if (header->AceType == ACCESS_ALLOWED_ACE_TYPE
                && (ace->Mask & forbidden_mask) != 0)
            {
                return false;
            }

            if (header->AceType == ACCESS_ALLOWED_ACE_TYPE
                && (ace->Mask & required_mask) == required_mask)
            {
                if (!directory
                    || ((header->AceFlags & OBJECT_INHERIT_ACE) != 0
                        && (header->AceFlags & CONTAINER_INHERIT_ACE) != 0))
                {
                    compatible_allow = true;
                }
            }
        }
        return compatible_allow;
    }

    bool reconcile_acl(
        const std::filesystem::path& path, PSID sid, permission access)
    {
        return reconcile_object_acl(path, sid, access);
    }

    bool revoke_acl(const std::filesystem::path& path, PSID sid)
    {
        return revoke_object_acl(path, sid);
    }
}
