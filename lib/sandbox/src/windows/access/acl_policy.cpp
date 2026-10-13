#include "acl_policy.h"
#include "error.h"

#include <array>
#include <cstddef>

namespace sandbox::detail::filesystem::windows
{
    Result<std::optional<capability_ace>> read_capability_ace(
        const std::filesystem::path& path,
        void* raw)
    {
        const auto* header = static_cast<const ACE_HEADER*>(raw);
        const BYTE type = header->AceType;
        const bool basic = type == ACCESS_ALLOWED_ACE_TYPE
            || type == ACCESS_DENIED_ACE_TYPE;
        const bool callback = type == ACCESS_ALLOWED_CALLBACK_ACE_TYPE
            || type == ACCESS_DENIED_CALLBACK_ACE_TYPE;
        const bool object = type == ACCESS_ALLOWED_OBJECT_ACE_TYPE
            || type == ACCESS_DENIED_OBJECT_ACE_TYPE
            || type == ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE
            || type == ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE;

        if (!basic && !callback && !object)
        {
            std::optional<capability_ace> empty;
            return Result<std::optional<capability_ace>>::success(std::move(empty));
        }

        const auto invalid = [&]() -> Result<std::optional<capability_ace>>
        {
            return Result<std::optional<capability_ace>>::failure(
                sandbox::detail::make_error(
                    "read_acl_ace",
                    "invalid_acl",
                    "access-control entry has an invalid SID layout",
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
            if ((flags & ACE_OBJECT_TYPE_PRESENT) != 0) offset += sizeof(GUID);
            if ((flags & ACE_INHERITED_OBJECT_TYPE_PRESENT) != 0) offset += sizeof(GUID);
        }
        if (header->AceSize < offset + offsetof(SID, SubAuthority))
            return invalid();

        auto* sid_bytes = static_cast<unsigned char*>(raw) + offset;
        const std::size_t sid_size = offsetof(SID, SubAuthority)
            + sizeof(DWORD) * sid_bytes[1];
        if (offset + sid_size > header->AceSize || !IsValidSid(sid_bytes))
            return invalid();

        std::optional<capability_ace> value = capability_ace{
            sid_bytes,
            static_cast<ACCESS_ALLOWED_ACE*>(raw)->Mask,
            header->AceFlags,
            type == ACCESS_DENIED_ACE_TYPE
                || type == ACCESS_DENIED_CALLBACK_ACE_TYPE
                || type == ACCESS_DENIED_OBJECT_ACE_TYPE
                || type == ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE,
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
            value = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE
                | DELETE | WRITE_DAC | (directory ? FILE_DELETE_CHILD : 0);
            break;
        default:
            return Result<ACCESS_MASK>::failure(sandbox::detail::make_error(
                "requested_access",
                "invalid_argument",
                "unknown filesystem permission"));
        }
        return Result<ACCESS_MASK>::success(std::move(value));
    }

    Result<bool> matches_capability_acl(
        const std::filesystem::path& path,
        PACL dacl,
        PSID sid,
        filesystem_access access,
        bool directory)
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
                return Result<bool>::failure(win32_error("GetAce", GetLastError(), path));

            auto ace_result = read_capability_ace(path, raw);
            if (ace_result.error)
                return Result<bool>::failure(std::move(*ace_result.error));
            const auto& ace = *ace_result.value;
            if (!ace || !EqualSid(ace->sid, sid)) continue;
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
            const bool child_directory = directory
                && (ace->flags & CONTAINER_INHERIT_ACE) != 0;
            const bool child_file = directory
                && (ace->flags & OBJECT_INHERIT_ACE) != 0;
            if ((child_directory || child_file)
                && (ace->flags & NO_PROPAGATE_INHERIT_ACE) != 0)
            {
                bool value = false;
                return Result<bool>::success(std::move(value));
            }

            auto& scopes = ace->deny ? denied : allowed;
            if ((ace->flags & INHERIT_ONLY_ACE) == 0)
                scopes[0] |= directory ? mask : mask & ~FILE_DELETE_CHILD;
            if (child_directory) scopes[1] |= mask;
            if (child_file) scopes[2] |= mask & ~FILE_DELETE_CHILD;
        }

        const auto exact = [&](std::size_t scope, bool dir) -> Result<bool>
        {
            auto expected = requested_access(access, dir);
            if (expected.error)
                return Result<bool>::failure(std::move(*expected.error));
            bool value = allowed[scope] == *expected.value
                && (denied[scope] & *expected.value) == 0;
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

    Result<bool> matches_traverse_acl(
        const std::filesystem::path& path,
        PACL dacl,
        PSID sid)
    {
        if (dacl == nullptr)
            return Result<bool>::success(false);

        ACCESS_MASK allowed = 0;
        ACCESS_MASK denied = 0;
        constexpr BYTE inheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
            | NO_PROPAGATE_INHERIT_ACE | INHERIT_ONLY_ACE;
        for (DWORD index = 0; index < dacl->AceCount; ++index)
        {
            void* raw = nullptr;
            if (!GetAce(dacl, index, &raw))
                return Result<bool>::failure(win32_error("GetAce", GetLastError(), path));
            auto parsed = read_capability_ace(path, raw);
            if (parsed.error)
                return Result<bool>::failure(std::move(*parsed.error));
            const auto& ace = *parsed.value;
            if (!ace || !EqualSid(ace->sid, sid)) continue;
            if (!ace->basic || (ace->flags & inheritance) != 0)
                return Result<bool>::success(false);

            GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE,
                FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
            ACCESS_MASK mask = ace->mask;
            MapGenericMask(&mask, &mapping);
            if (ace->deny) denied |= mask;
            else allowed |= mask;
        }
        // FILE_TRAVERSE is the *only* right intentionally added. In
        // particular, FILE_LIST_DIRECTORY (bit 0) is never granted.
        return Result<bool>::success(allowed == FILE_TRAVERSE
            && (denied & FILE_TRAVERSE) == 0);
    }
}
