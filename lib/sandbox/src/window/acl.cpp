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
                {
                    if (LocalFree(memory) != nullptr) { /* Explicit descriptors use acl_object::close. */ }
                }
            }
        };
        using local_memory = std::unique_ptr<void, local_free>;

        template <typename Action>
        bool with_object(const std::filesystem::path& path, Action&& action)
        {
            acl_object object(path);
            std::optional<Error> failure;
            bool result = false;
            try { object.inspect(); object.read(); result = action(object); }
            catch (...) { failure = sandbox::detail::capture_exception("filesystem_acl", std::current_exception()); }
            if (auto cleanup = object.close())
            {
                if (failure)
                {
                    std::vector<Error> causes;
                    causes.push_back(std::move(*failure));
                    causes.push_back(std::move(*cleanup));
                    failure = sandbox::detail::make_error("filesystem_acl", "operation_failed",
                        "ACL operation and cleanup failed", nullptr, std::move(causes));
                }
                else failure = std::move(cleanup);
            }
            if (failure) sandbox::detail::throw_error(std::move(*failure));
            return result;
        }

        void grant(const std::filesystem::path& path, acl_object& object, PSID sid, permission access)
        {
            EXPLICIT_ACCESSW entry{};
            entry.grfAccessPermissions = requested_access(access, object.directory());
            entry.grfAccessMode = SET_ACCESS;
            entry.grfInheritance = object.directory() ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
            entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            entry.Trustee.ptstrName = static_cast<LPWSTR>(sid);
            auto storage = without_capability_sid(path, object.dacl(), sid);
            PACL updated = nullptr;
            const DWORD code = SetEntriesInAclW(1, &entry,
                storage.empty() ? nullptr : reinterpret_cast<PACL>(storage.data()), &updated);
            if (code != ERROR_SUCCESS) throw_win32("SetEntriesInAclW", code, path);
            local_memory updated_memory(updated);
            std::optional<Error> failure;
            try { write_object_dacl(path, updated, object.descriptor()); }
            catch (...) { failure = sandbox::detail::capture_exception("grant_acl", std::current_exception()); }
            if (LocalFree(updated_memory.release()) != nullptr)
            {
                auto cleanup = sandbox::detail::make_native_error("LocalFree", GetLastError(), path);
                if (failure)
                {
                    std::vector<Error> causes;
                    causes.push_back(std::move(*failure));
                    causes.push_back(std::move(cleanup));
                    failure = sandbox::detail::make_error("grant_acl", "operation_failed",
                        "ACL write and cleanup failed", nullptr, std::move(causes));
                }
                else failure = std::move(cleanup);
            }
            if (failure) sandbox::detail::throw_error(std::move(*failure));
        }

        bool contains(const std::filesystem::path& path, PACL dacl, PSID sid)
        {
            if (dacl == nullptr) return false;
            for (DWORD index = 0; index < dacl->AceCount; ++index)
            {
                void* raw = nullptr;
                if (!GetAce(dacl, index, &raw)) throw_win32("GetAce", GetLastError(), path);
                const auto ace = read_capability_ace(path, raw);
                if (ace && EqualSid(ace->sid, sid)) return true;
            }
            return false;
        }
    }

    bool compatible_acl(const std::filesystem::path& path, PSID sid, permission access, bool directory)
    {
        return with_object(path, [&](acl_object& object)
        {
            return object.directory() == directory
                && matches_capability_acl(path, object.dacl(), sid, access, directory);
        });
    }

    bool apply_object_acl(const std::filesystem::path& path, PSID sid, permission access, registry_mode mode)
    {
        return with_object(path, [&](acl_object& object)
        {
            if (mode == registry_mode::reconcile
                && matches_capability_acl(path, object.dacl(), sid, access, object.directory()))
                return false;
            grant(path, object, sid, access);
            object.read();
            if (!matches_capability_acl(path, object.dacl(), sid, access, object.directory()))
                sandbox::detail::throw_error(sandbox::detail::make_error("verify_acl_update",
                    "acl_verification_error", "capability ACL differs after update",
                    {{"path", sandbox::detail::error_path_text(path)}}));
            return true;
        });
    }

    bool revoke_acl(const std::filesystem::path& path, PSID sid)
    {
        return with_object(path, [&](acl_object& object)
        {
            if (!contains(path, object.dacl(), sid)) return false;
            auto storage = without_capability_sid(path, object.dacl(), sid);
            write_object_dacl(path, reinterpret_cast<PACL>(storage.data()), object.descriptor());
            object.read();
            if (contains(path, object.dacl(), sid))
                sandbox::detail::throw_error(sandbox::detail::make_error("verify_acl_revoke",
                    "acl_verification_error", "capability ACE remained after revoke",
                    {{"path", sandbox::detail::error_path_text(path)}}));
            return true;
        });
    }
}



