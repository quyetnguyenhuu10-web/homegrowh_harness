#include "acl.h"
#include "acl_object.h"
#include "dacl.h"
#include "error.h"

#include <Aclapi.h>
#include <memory>
#include <utility>

namespace sandbox::detail::filesystem::windows
{
    namespace
    {
        struct local_free
        {
            void operator()(void* memory) const noexcept
            {
                if (memory != nullptr)
                    LocalFree(memory);
            }
        };
        using local_memory = std::unique_ptr<void, local_free>;

        template <typename Action>
        Result<bool> with_object(
            const std::filesystem::path& path,
            Action&& action)
        {
            acl_object object(path);
            std::optional<Error> failure;
            bool value = false;

            auto opened = object.open();
            if (opened.error)
                failure = std::move(*opened.error);

            if (!failure)
            {
                auto inspected = object.inspect();
                if (inspected.error)
                    failure = std::move(*inspected.error);
            }
            if (!failure)
            {
                auto read = object.read();
                if (read.error)
                    failure = std::move(*read.error);
            }
            if (!failure)
            {
                auto acted = action(object);
                if (acted.error)
                    failure = std::move(*acted.error);
                else
                    value = *acted.value;
            }

            if (auto cleanup = object.close())
            {
                if (failure)
                {
                    std::vector<Error> causes;
                    causes.push_back(std::move(*failure));
                    causes.push_back(std::move(*cleanup));
                    failure = sandbox::detail::make_error(
                        "filesystem_acl",
                        "operation_failed",
                        "ACL operation and cleanup failed",
                        nullptr,
                        std::move(causes));
                }
                else
                {
                    failure = std::move(cleanup);
                }
            }

            if (failure)
                return Result<bool>::failure(std::move(*failure));
            return Result<bool>::success(std::move(value));
        }

        Result<void> grant(
            const std::filesystem::path& path,
            acl_object& object,
            PSID sid,
            filesystem_access access)
        {
            auto access_mask = requested_access(access, object.directory());
            if (access_mask.error)
                return Result<void>::failure(std::move(*access_mask.error));

            EXPLICIT_ACCESSW entry{};
            entry.grfAccessPermissions = *access_mask.value;
            entry.grfAccessMode = SET_ACCESS;
            entry.grfInheritance = object.directory()
                ? SUB_CONTAINERS_AND_OBJECTS_INHERIT
                : NO_INHERITANCE;
            entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            entry.Trustee.ptstrName = static_cast<LPWSTR>(sid);

            auto storage = without_capability_sid(path, object.dacl(), sid);
            if (storage.error)
                return Result<void>::failure(std::move(*storage.error));

            PACL updated = nullptr;
            const DWORD code = SetEntriesInAclW(
                1,
                &entry,
                storage.value->empty()
                    ? nullptr
                    : reinterpret_cast<PACL>(storage.value->data()),
                &updated);
            if (code != ERROR_SUCCESS)
                return Result<void>::failure(
                    win32_error("SetEntriesInAclW", code, path));

            local_memory updated_memory(updated);
            std::optional<Error> failure;
            auto written = write_object_dacl(path, updated, object.descriptor());
            if (written.error)
                failure = std::move(*written.error);

            if (LocalFree(updated_memory.release()) != nullptr)
            {
                Error cleanup = sandbox::detail::make_native_error(
                    "LocalFree", GetLastError(), path);
                if (failure)
                {
                    std::vector<Error> causes;
                    causes.push_back(std::move(*failure));
                    causes.push_back(std::move(cleanup));
                    failure = sandbox::detail::make_error(
                        "grant_acl",
                        "operation_failed",
                        "ACL write and cleanup failed",
                        nullptr,
                        std::move(causes));
                }
                else
                {
                    failure = std::move(cleanup);
                }
            }

            if (failure)
                return Result<void>::failure(std::move(*failure));
            return Result<void>::success();
        }

        Result<bool> contains(
            const std::filesystem::path& path,
            PACL dacl,
            PSID sid)
        {
            if (dacl == nullptr)
            {
                bool value = false;
                return Result<bool>::success(std::move(value));
            }
            for (DWORD index = 0; index < dacl->AceCount; ++index)
            {
                void* raw = nullptr;
                if (!GetAce(dacl, index, &raw))
                    return Result<bool>::failure(
                        win32_error("GetAce", GetLastError(), path));
                auto ace = read_capability_ace(path, raw);
                if (ace.error)
                    return Result<bool>::failure(std::move(*ace.error));
                if (*ace.value && EqualSid((*ace.value)->sid, sid))
                {
                    bool value = true;
                    return Result<bool>::success(std::move(value));
                }
            }
            bool value = false;
            return Result<bool>::success(std::move(value));
        }
    }

    Result<bool> compatible_acl(
        const std::filesystem::path& path,
        PSID sid,
        filesystem_access access,
        bool directory)
    {
        return with_object(path, [&](acl_object& object) -> Result<bool>
        {
            if (object.directory() != directory)
            {
                bool value = false;
                return Result<bool>::success(std::move(value));
            }
            return matches_capability_acl(
                path, object.dacl(), sid, access, directory);
        });
    }

    Result<bool> apply_object_acl(
        const std::filesystem::path& path,
        PSID sid,
        filesystem_access access,
        registry_mode mode)
    {
        return with_object(path, [&](acl_object& object) -> Result<bool>
        {
            if (mode == registry_mode::reconcile)
            {
                auto matches = matches_capability_acl(
                    path, object.dacl(), sid, access, object.directory());
                if (matches.error)
                    return Result<bool>::failure(std::move(*matches.error));
                if (*matches.value)
                {
                    bool value = false;
                    return Result<bool>::success(std::move(value));
                }
            }

            auto granted = grant(path, object, sid, access);
            if (granted.error)
                return Result<bool>::failure(std::move(*granted.error));

            auto reread = object.read();
            if (reread.error)
                return Result<bool>::failure(std::move(*reread.error));

            auto matches = matches_capability_acl(
                path, object.dacl(), sid, access, object.directory());
            if (matches.error)
                return Result<bool>::failure(std::move(*matches.error));
            if (!*matches.value)
            {
                return Result<bool>::failure(sandbox::detail::make_error(
                    "verify_acl_update",
                    "acl_verification_error",
                    "capability ACL differs after update",
                    {{"path", sandbox::detail::error_path_text(path)}}));
            }

            bool value = true;
            return Result<bool>::success(std::move(value));
        });
    }

    Result<bool> revoke_acl(const std::filesystem::path& path, PSID sid)
    {
        return with_object(path, [&](acl_object& object) -> Result<bool>
        {
            auto present = contains(path, object.dacl(), sid);
            if (present.error)
                return Result<bool>::failure(std::move(*present.error));
            if (!*present.value)
            {
                bool value = false;
                return Result<bool>::success(std::move(value));
            }

            auto storage = without_capability_sid(path, object.dacl(), sid);
            if (storage.error)
                return Result<bool>::failure(std::move(*storage.error));
            auto written = write_object_dacl(
                path,
                reinterpret_cast<PACL>(storage.value->data()),
                object.descriptor());
            if (written.error)
                return Result<bool>::failure(std::move(*written.error));

            auto reread = object.read();
            if (reread.error)
                return Result<bool>::failure(std::move(*reread.error));
            auto remains = contains(path, object.dacl(), sid);
            if (remains.error)
                return Result<bool>::failure(std::move(*remains.error));
            if (*remains.value)
            {
                return Result<bool>::failure(sandbox::detail::make_error(
                    "verify_acl_revoke",
                    "acl_verification_error",
                    "capability ACE remained after revoke",
                    {{"path", sandbox::detail::error_path_text(path)}}));
            }

            bool value = true;
            return Result<bool>::success(std::move(value));
        });
    }
}