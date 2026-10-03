#include "acl_policy.h"
#include "error.h"
#include <array>
#include <cstddef>

namespace sandbox::detail::filesystem::windows
{
    std::optional<capability_ace> read_capability_ace(const std::filesystem::path& path, void* raw)
    {
        const auto* header = static_cast<const ACE_HEADER*>(raw);
        const BYTE type = header->AceType;
        const bool basic = type == ACCESS_ALLOWED_ACE_TYPE || type == ACCESS_DENIED_ACE_TYPE;
        const bool callback = type == ACCESS_ALLOWED_CALLBACK_ACE_TYPE || type == ACCESS_DENIED_CALLBACK_ACE_TYPE;
        const bool object = type == ACCESS_ALLOWED_OBJECT_ACE_TYPE || type == ACCESS_DENIED_OBJECT_ACE_TYPE
            || type == ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE || type == ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE;
        if (!basic && !callback && !object) return std::nullopt;
        const auto invalid = [&]
        {
            sandbox::detail::throw_error(sandbox::detail::make_error("read_acl_ace", "invalid_acl",
                "access-control entry has an invalid SID layout",
                {{"path", sandbox::detail::error_path_text(path)}, {"ace_type", type}, {"ace_size", header->AceSize}}));
        };
        std::size_t offset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
        if (object)
        {
            offset = offsetof(ACCESS_ALLOWED_OBJECT_ACE, ObjectType);
            if (header->AceSize < offset) invalid();
            const DWORD flags = static_cast<ACCESS_ALLOWED_OBJECT_ACE*>(raw)->Flags;
            if ((flags & ACE_OBJECT_TYPE_PRESENT) != 0) offset += sizeof(GUID);
            if ((flags & ACE_INHERITED_OBJECT_TYPE_PRESENT) != 0) offset += sizeof(GUID);
        }
        if (header->AceSize < offset + offsetof(SID, SubAuthority)) invalid();
        auto* sid_bytes = static_cast<unsigned char*>(raw) + offset;
        const std::size_t sid_size = offsetof(SID, SubAuthority) + sizeof(DWORD) * sid_bytes[1];
        if (offset + sid_size > header->AceSize || !IsValidSid(sid_bytes)) invalid();
        return capability_ace{sid_bytes, static_cast<ACCESS_ALLOWED_ACE*>(raw)->Mask,
            header->AceFlags,
            type == ACCESS_DENIED_ACE_TYPE || type == ACCESS_DENIED_CALLBACK_ACE_TYPE
                || type == ACCESS_DENIED_OBJECT_ACE_TYPE || type == ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE,
            basic};
    }

    ACCESS_MASK requested_access(permission access, bool directory)
    {
        switch (access)
        {
        case permission::read_only: return FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        case permission::read_write:
            return FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE | WRITE_DAC
                | (directory ? FILE_DELETE_CHILD : 0);
        }
        sandbox::detail::throw_error(sandbox::detail::make_error("requested_access",
            "invalid_argument", "unknown filesystem permission"));
    }

    bool matches_capability_acl(
        const std::filesystem::path& path, PACL dacl, PSID sid, permission access, bool directory)
    {
        if (dacl == nullptr) return false;
        // Scopes: this object, future child directories, future child files.
        std::array<ACCESS_MASK, 3> allowed{}, denied{};
        for (DWORD index = 0; index < dacl->AceCount; ++index)
        {
            void* raw = nullptr;
            if (!GetAce(dacl, index, &raw)) throw_win32("GetAce", GetLastError(), path);
            const auto ace = read_capability_ace(path, raw);
            if (!ace || !EqualSid(ace->sid, sid)) continue;
            if (!ace->basic) return false;
            GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
            ACCESS_MASK mask = ace->mask;
            MapGenericMask(&mask, &mapping);
            const bool child_directory = directory && (ace->flags & CONTAINER_INHERIT_ACE) != 0;
            const bool child_file = directory && (ace->flags & OBJECT_INHERIT_ACE) != 0;
            if ((child_directory || child_file) && (ace->flags & NO_PROPAGATE_INHERIT_ACE) != 0)
                return false;
            auto& scopes = ace->deny ? denied : allowed;
            if ((ace->flags & INHERIT_ONLY_ACE) == 0)
                scopes[0] |= directory ? mask : mask & ~FILE_DELETE_CHILD;
            if (child_directory) scopes[1] |= mask;
            if (child_file) scopes[2] |= mask & ~FILE_DELETE_CHILD;
        }
        const auto exact = [&](std::size_t scope, bool dir)
        {
            const ACCESS_MASK expected = requested_access(access, dir);
            return allowed[scope] == expected && (denied[scope] & expected) == 0;
        };
        return exact(0, directory) && (!directory || (exact(1, true) && exact(2, false)));
    }
}

