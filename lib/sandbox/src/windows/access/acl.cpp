#include "acl.h"
#include "../../error/error.shared_leaf.h"

#include <Aclapi.h>
#include <array>
#include <cstddef>
#include <cstring>
#include <memory>
#include <utility>

namespace sandbox::detail::filesystem::windows
{
Result<std::optional<capability_ace>> read_capability_ace(const std::filesystem::path& path, void* raw)
{
    const auto* header = static_cast<const ACE_HEADER*>(raw);
    const BYTE type = header->AceType;
    const bool basic = type == ACCESS_ALLOWED_ACE_TYPE || type == ACCESS_DENIED_ACE_TYPE;
    const bool callback = type == ACCESS_ALLOWED_CALLBACK_ACE_TYPE || type == ACCESS_DENIED_CALLBACK_ACE_TYPE;
    const bool object = type == ACCESS_ALLOWED_OBJECT_ACE_TYPE || type == ACCESS_DENIED_OBJECT_ACE_TYPE ||
                        type == ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE ||
                        type == ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE;

    if (!basic && !callback && !object)
    {
        std::optional<capability_ace> empty;
        return Result<std::optional<capability_ace>>::success(std::move(empty));
    }

    const auto invalid = [&]() -> Result<std::optional<capability_ace>>
    {
        return Result<std::optional<capability_ace>>::failure(sandbox::detail::make_error(
            "read_acl_ace", "invalid_acl", "access-control entry has an invalid SID layout",
            {{"path", sandbox::detail::error_path_text(path)},
             {"ace_type", type},
             {"ace_size", header->AceSize}}));
    };

    std::size_t offset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
    if (object)
    {
        offset = offsetof(ACCESS_ALLOWED_OBJECT_ACE, ObjectType);
        if (header->AceSize < offset)
            return invalid();
        const DWORD flags = static_cast<ACCESS_ALLOWED_OBJECT_ACE*>(raw)->Flags;
        if ((flags & ACE_OBJECT_TYPE_PRESENT) != 0)
            offset += sizeof(GUID);
        if ((flags & ACE_INHERITED_OBJECT_TYPE_PRESENT) != 0)
            offset += sizeof(GUID);
    }
    if (header->AceSize < offset + offsetof(SID, SubAuthority))
        return invalid();

    auto* sid_bytes = static_cast<unsigned char*>(raw) + offset;
    const std::size_t sid_size = offsetof(SID, SubAuthority) + sizeof(DWORD) * sid_bytes[1];
    if (offset + sid_size > header->AceSize || !IsValidSid(sid_bytes))
        return invalid();

    std::optional<capability_ace> value = capability_ace{
        sid_bytes,
        static_cast<ACCESS_ALLOWED_ACE*>(raw)->Mask,
        header->AceFlags,
        type == ACCESS_DENIED_ACE_TYPE || type == ACCESS_DENIED_CALLBACK_ACE_TYPE ||
            type == ACCESS_DENIED_OBJECT_ACE_TYPE || type == ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE,
        basic,
    };
    return Result<std::optional<capability_ace>>::success(std::move(value));
}

Result<ACCESS_MASK> requested_access(filesystem_access access, bool directory)
{
    ACCESS_MASK value = 0;
    switch (access)
    {
    case filesystem_access::read_only:
        value = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        break;
    case filesystem_access::read_write:
        value = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE | WRITE_DAC |
                (directory ? FILE_DELETE_CHILD : 0);
        break;
    default:
        return Result<ACCESS_MASK>::failure(sandbox::detail::make_error(
            "requested_access", "invalid_argument", "unknown filesystem permission"));
    }
    return Result<ACCESS_MASK>::success(std::move(value));
}

Result<bool> matches_capability_acl(const std::filesystem::path& path, PACL dacl, PSID sid,
                                    filesystem_access access, bool directory)
{
    if (dacl == nullptr)
    {
        bool value = false;
        return Result<bool>::success(std::move(value));
    }

    std::array<ACCESS_MASK, 3> allowed{}, denied{};
    for (DWORD index = 0; index < dacl->AceCount; ++index)
    {
        void* raw = nullptr;
        if (!GetAce(dacl, index, &raw))
            return Result<bool>::failure(sandbox::detail::make_native_error("GetAce", GetLastError(), path));

        auto ace_result = read_capability_ace(path, raw);
        if (ace_result.error)
            return Result<bool>::failure(std::move(*ace_result.error));
        const auto& ace = *ace_result.value;
        if (!ace || !EqualSid(ace->sid, sid))
            continue;
        if (!ace->basic)
        {
            bool value = false;
            return Result<bool>::success(std::move(value));
        }

        GENERIC_MAPPING mapping{
            FILE_GENERIC_READ,
            FILE_GENERIC_WRITE,
            FILE_GENERIC_EXECUTE,
            FILE_ALL_ACCESS,
        };
        ACCESS_MASK mask = ace->mask;
        MapGenericMask(&mask, &mapping);
        const bool child_directory = directory && (ace->flags & CONTAINER_INHERIT_ACE) != 0;
        const bool child_file = directory && (ace->flags & OBJECT_INHERIT_ACE) != 0;
        if ((child_directory || child_file) && (ace->flags & NO_PROPAGATE_INHERIT_ACE) != 0)
        {
            bool value = false;
            return Result<bool>::success(std::move(value));
        }

        auto& scopes = ace->deny ? denied : allowed;
        if ((ace->flags & INHERIT_ONLY_ACE) == 0)
            scopes[0] |= directory ? mask : mask & ~FILE_DELETE_CHILD;
        if (child_directory)
            scopes[1] |= mask;
        if (child_file)
            scopes[2] |= mask & ~FILE_DELETE_CHILD;
    }

    const auto exact = [&](std::size_t scope, bool dir) -> Result<bool>
    {
        auto expected = requested_access(access, dir);
        if (expected.error)
            return Result<bool>::failure(std::move(*expected.error));
        bool value = allowed[scope] == *expected.value && (denied[scope] & *expected.value) == 0;
        return Result<bool>::success(std::move(value));
    };

    auto object_exact = exact(0, directory);
    if (object_exact.error)
        return Result<bool>::failure(std::move(*object_exact.error));
    if (!*object_exact.value || !directory)
        return Result<bool>::success(std::move(*object_exact.value));

    auto directory_exact = exact(1, true);
    if (directory_exact.error)
        return Result<bool>::failure(std::move(*directory_exact.error));
    if (!*directory_exact.value)
    {
        bool value = false;
        return Result<bool>::success(std::move(value));
    }
    return exact(2, false);
}

Result<bool> matches_traverse_acl(const std::filesystem::path& path, PACL dacl, PSID sid)
{
    if (dacl == nullptr)
        return Result<bool>::success(false);

    ACCESS_MASK allowed = 0;
    ACCESS_MASK denied = 0;
    constexpr BYTE inheritance =
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE | NO_PROPAGATE_INHERIT_ACE | INHERIT_ONLY_ACE;
    for (DWORD index = 0; index < dacl->AceCount; ++index)
    {
        void* raw = nullptr;
        if (!GetAce(dacl, index, &raw))
            return Result<bool>::failure(sandbox::detail::make_native_error("GetAce", GetLastError(), path));
        auto parsed = read_capability_ace(path, raw);
        if (parsed.error)
            return Result<bool>::failure(std::move(*parsed.error));
        const auto& ace = *parsed.value;
        if (!ace || !EqualSid(ace->sid, sid))
            continue;
        if (!ace->basic || (ace->flags & inheritance) != 0)
            return Result<bool>::success(false);

        GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
        ACCESS_MASK mask = ace->mask;
        MapGenericMask(&mask, &mapping);
        if (ace->deny)
            denied |= mask;
        else
            allowed |= mask;
    }
    // FILE_TRAVERSE is the *only* right intentionally added. In
    // particular, FILE_LIST_DIRECTORY (bit 0) is never granted.
    return Result<bool>::success(allowed == FILE_TRAVERSE && (denied & FILE_TRAVERSE) == 0);
}

Result<std::vector<unsigned char>> without_capability_sid(const std::filesystem::path& path, PACL original,
                                                          PSID sid)
{
    if (original == nullptr)
    {
        std::vector<unsigned char> empty;
        return Result<std::vector<unsigned char>>::success(std::move(empty));
    }

    std::vector<unsigned char> storage(original->AclSize);
    std::memcpy(storage.data(), original, storage.size());
    auto* acl = reinterpret_cast<PACL>(storage.data());
    for (DWORD index = acl->AceCount; index != 0; --index)
    {
        void* raw = nullptr;
        if (!GetAce(acl, index - 1, &raw))
        {
            return Result<std::vector<unsigned char>>::failure(
                sandbox::detail::make_native_error("GetAce", GetLastError(), path));
        }
        auto ace = read_capability_ace(path, raw);
        if (ace.error)
            return Result<std::vector<unsigned char>>::failure(std::move(*ace.error));
        if (*ace.value && EqualSid((*ace.value)->sid, sid) && !DeleteAce(acl, index - 1))
        {
            return Result<std::vector<unsigned char>>::failure(
                sandbox::detail::make_native_error("DeleteAce", GetLastError(), path));
        }
    }
    return Result<std::vector<unsigned char>>::success(std::move(storage));
}

Result<void> write_object_dacl(const std::filesystem::path& path, PACL dacl, PSECURITY_DESCRIPTOR original)
{
    SECURITY_DESCRIPTOR_CONTROL control = 0;
    DWORD revision = 0;
    if (!GetSecurityDescriptorControl(original, &control, &revision))
        return Result<void>::failure(
            sandbox::detail::make_native_error("GetSecurityDescriptorControl", GetLastError(), path));

    SECURITY_DESCRIPTOR descriptor{};
    if (!InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION))
        return Result<void>::failure(
            sandbox::detail::make_native_error("InitializeSecurityDescriptor", GetLastError(), path));

    if (!SetSecurityDescriptorDacl(&descriptor, TRUE, dacl, (control & SE_DACL_DEFAULTED) != 0))
    {
        return Result<void>::failure(
            sandbox::detail::make_native_error("SetSecurityDescriptorDacl", GetLastError(), path));
    }

    constexpr SECURITY_DESCRIPTOR_CONTROL inheritance_bits =
        SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED | SE_DACL_AUTO_INHERIT_REQ;
    if (!SetSecurityDescriptorControl(&descriptor, inheritance_bits,
                                      (control & SE_DACL_PROTECTED) | SE_DACL_AUTO_INHERITED |
                                          SE_DACL_AUTO_INHERIT_REQ))
    {
        return Result<void>::failure(
            sandbox::detail::make_native_error("SetSecurityDescriptorControl", GetLastError(), path));
    }

    if (!SetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, &descriptor))
        return Result<void>::failure(
            sandbox::detail::make_native_error("SetFileSecurityW", GetLastError(), path));

    return Result<void>::success();
}

acl_object::~acl_object() { (void)close(); }

Result<void> acl_object::open()
{
    handle_ = CreateFileW(path_.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
                          FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (handle_ == INVALID_HANDLE_VALUE)
    {
        const DWORD code = GetLastError();
        handle_ = nullptr;
        return Result<void>::failure(sandbox::detail::make_native_error("CreateFileW", code, path_));
    }
    return Result<void>::success();
}

Result<void> acl_object::inspect()
{
    if (!GetFileInformationByHandle(handle_, &information_))
        return Result<void>::failure(
            sandbox::detail::make_native_error("GetFileInformationByHandle", GetLastError(), path_));

    const bool reparse = (information_.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    if (reparse || (!directory() && information_.nNumberOfLinks > 1))
    {
        return Result<void>::failure(sandbox::detail::make_error(
            "inspect_filesystem_object", "unsupported_path",
            reparse ? "reparse points are not supported" : "hard-linked files are not supported",
            {{"path", sandbox::detail::error_path_text(path_)},
             {"reason", reparse ? "reparse_point" : "hard_link"}}));
    }
    return Result<void>::success();
}

Result<void> acl_object::read()
{
    if (descriptor_ != nullptr)
    {
        auto* old = std::exchange(descriptor_, nullptr);
        dacl_ = nullptr;
        if (LocalFree(old) != nullptr)
        {
            return Result<void>::failure(
                sandbox::detail::make_native_error("LocalFree(security descriptor)", GetLastError(), path_));
        }
    }

    const DWORD code = GetSecurityInfo(handle_, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
                                       &dacl_, nullptr, &descriptor_);
    if (code != ERROR_SUCCESS)
        return Result<void>::failure(sandbox::detail::make_native_error("GetSecurityInfo", code, path_));
    return Result<void>::success();
}

std::optional<Error> acl_object::close()
{
    std::vector<Error> errors;
    if (descriptor_ != nullptr)
    {
        auto* old = std::exchange(descriptor_, nullptr);
        dacl_ = nullptr;
        if (LocalFree(old) != nullptr)
        {
            errors.push_back(sandbox::detail::make_native_error("LocalFree", GetLastError(), path_));
        }
    }
    if (handle_ != nullptr)
    {
        HANDLE handle = std::exchange(handle_, nullptr);
        if (!CloseHandle(handle))
        {
            errors.push_back(sandbox::detail::make_native_error("CloseHandle", GetLastError(), path_));
        }
    }
    if (errors.empty())
        return std::nullopt;
    if (errors.size() == 1)
        return std::move(errors.front());
    return sandbox::detail::make_error("close_acl_object", "operation_failed",
                                       "filesystem object cleanup failed", nullptr, std::move(errors));
}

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

template <typename Action> Result<bool> with_object(const std::filesystem::path& path, Action&& action)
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
            failure =
                sandbox::detail::make_error("filesystem_acl", "operation_failed",
                                            "ACL operation and cleanup failed", nullptr, std::move(causes));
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

Result<void> grant_mask(const std::filesystem::path& path, acl_object& object, PSID sid,
                        ACCESS_MASK access_mask, bool inherit)
{
    EXPLICIT_ACCESSW entry{};
    entry.grfAccessPermissions = access_mask;
    entry.grfAccessMode = SET_ACCESS;
    entry.grfInheritance = inherit ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
    entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
    entry.Trustee.ptstrName = static_cast<LPWSTR>(sid);

    auto storage = without_capability_sid(path, object.dacl(), sid);
    if (storage.error)
        return Result<void>::failure(std::move(*storage.error));

    PACL updated = nullptr;
    const DWORD code = SetEntriesInAclW(
        1, &entry, storage.value->empty() ? nullptr : reinterpret_cast<PACL>(storage.value->data()),
        &updated);
    if (code != ERROR_SUCCESS)
        return Result<void>::failure(sandbox::detail::make_native_error("SetEntriesInAclW", code, path));

    local_memory updated_memory(updated);
    std::optional<Error> failure;
    auto written = write_object_dacl(path, updated, object.descriptor());
    if (written.error)
        failure = std::move(*written.error);

    if (LocalFree(updated_memory.release()) != nullptr)
    {
        Error cleanup = sandbox::detail::make_native_error("LocalFree", GetLastError(), path);
        if (failure)
        {
            std::vector<Error> causes;
            causes.push_back(std::move(*failure));
            causes.push_back(std::move(cleanup));
            failure = sandbox::detail::make_error("grant_acl", "operation_failed",
                                                  "ACL write and cleanup failed", nullptr, std::move(causes));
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

Result<void> grant(const std::filesystem::path& path, acl_object& object, PSID sid, filesystem_access access)
{
    auto mask = requested_access(access, object.directory());
    if (mask.error)
        return Result<void>::failure(std::move(*mask.error));
    return grant_mask(path, object, sid, *mask.value, object.directory());
}

Result<bool> contains(const std::filesystem::path& path, PACL dacl, PSID sid)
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
            return Result<bool>::failure(sandbox::detail::make_native_error("GetAce", GetLastError(), path));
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
} // namespace

Result<bool> compatible_acl(const std::filesystem::path& path, PSID sid, filesystem_access access,
                            bool directory)
{
    return with_object(path,
                       [&](acl_object& object) -> Result<bool>
                       {
                           if (object.directory() != directory)
                           {
                               bool value = false;
                               return Result<bool>::success(std::move(value));
                           }
                           return matches_capability_acl(path, object.dacl(), sid, access, directory);
                       });
}

Result<bool> apply_object_acl(const std::filesystem::path& path, PSID sid, filesystem_access access,
                              registry_mode mode)
{
    return with_object(
        path,
        [&](acl_object& object) -> Result<bool>
        {
            if (mode == registry_mode::reconcile)
            {
                auto matches = matches_capability_acl(path, object.dacl(), sid, access, object.directory());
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

            auto matches = matches_capability_acl(path, object.dacl(), sid, access, object.directory());
            if (matches.error)
                return Result<bool>::failure(std::move(*matches.error));
            if (!*matches.value)
            {
                return Result<bool>::failure(sandbox::detail::make_error(
                    "verify_acl_update", "acl_verification_error", "capability ACL differs after update",
                    {{"path", sandbox::detail::error_path_text(path)}}));
            }

            bool value = true;
            return Result<bool>::success(std::move(value));
        });
}

Result<bool> apply_traverse_acl(const std::filesystem::path& path, PSID sid, registry_mode mode)
{
    return with_object(path,
                       [&](acl_object& object) -> Result<bool>
                       {
                           if (!object.directory())
                               return Result<bool>::failure(sandbox::detail::make_error(
                                   "apply_traverse_acl", "unsupported_path",
                                   "Traversal permission is valid only for a directory",
                                   {{{"path", sandbox::detail::error_path_text(path)}}}));

                           if (mode == registry_mode::reconcile)
                           {
                               auto exact = matches_traverse_acl(path, object.dacl(), sid);
                               if (exact.error)
                                   return Result<bool>::failure(std::move(*exact.error));
                               if (*exact.value)
                                   return Result<bool>::success(false);
                           }

                           // Explicit non-inheriting ACE on this ancestor only: it cannot
                           // propagate read/list/write permissions into siblings or files.
                           auto granted = grant_mask(path, object, sid, FILE_TRAVERSE, false);
                           if (granted.error)
                               return Result<bool>::failure(std::move(*granted.error));
                           auto reread = object.read();
                           if (reread.error)
                               return Result<bool>::failure(std::move(*reread.error));
                           auto exact = matches_traverse_acl(path, object.dacl(), sid);
                           if (exact.error)
                               return Result<bool>::failure(std::move(*exact.error));
                           if (!*exact.value)
                               return Result<bool>::failure(sandbox::detail::make_error(
                                   "verify_traverse_acl", "acl_verification_error",
                                   "Ancestor ACE must grant only non-inheriting FILE_TRAVERSE",
                                   {{{"path", sandbox::detail::error_path_text(path)}}}));
                           return Result<bool>::success(true);
                       });
}

Result<bool> compatible_traverse_acl(const std::filesystem::path& path, PSID sid)
{
    return with_object(path,
                       [&](acl_object& object) -> Result<bool>
                       {
                           if (!object.directory())
                               return Result<bool>::success(false);
                           return matches_traverse_acl(path, object.dacl(), sid);
                       });
}

Result<bool> revoke_acl(const std::filesystem::path& path, PSID sid)
{
    return with_object(
        path,
        [&](acl_object& object) -> Result<bool>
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
            auto written =
                write_object_dacl(path, reinterpret_cast<PACL>(storage.value->data()), object.descriptor());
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
                    "verify_acl_revoke", "acl_verification_error", "capability ACE remained after revoke",
                    {{"path", sandbox::detail::error_path_text(path)}}));
            }

            bool value = true;
            return Result<bool>::success(std::move(value));
        });
}
} // namespace sandbox::detail::filesystem::windows
