#include "dacl.h"

#include "error.h"
#include "acl_policy.h"

#include <cstring>

namespace sandbox::detail::filesystem::windows
{
    std::vector<unsigned char> without_capability_sid(
        const std::filesystem::path& path, PACL original, PSID sid)
    {
        if (original == nullptr)
            return {};
        std::vector<unsigned char> storage(original->AclSize);
        std::memcpy(storage.data(), original, storage.size());
        auto* acl = reinterpret_cast<PACL>(storage.data());
        for (DWORD index = acl->AceCount; index != 0; --index)
        {
            void* raw = nullptr;
            if (!GetAce(acl, index - 1, &raw))
                throw_win32("GetAce", GetLastError(), path);
            const auto ace = read_capability_ace(path, raw);
            if (ace && EqualSid(ace->sid, sid) && !DeleteAce(acl, index - 1))
                throw_win32("DeleteAce", GetLastError(), path);
        }
        return storage;
    }

    void write_object_dacl(
        const std::filesystem::path& path, PACL dacl, PSECURITY_DESCRIPTOR original)
    {
        SECURITY_DESCRIPTOR_CONTROL control = 0;
        DWORD revision = 0;
        if (!GetSecurityDescriptorControl(original, &control, &revision))
            throw_win32("GetSecurityDescriptorControl", GetLastError(), path);
        SECURITY_DESCRIPTOR descriptor{};
        if (!InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION))
            throw_win32("InitializeSecurityDescriptor", GetLastError(), path);
        if (!SetSecurityDescriptorDacl(&descriptor, TRUE, dacl,
                (control & SE_DACL_DEFAULTED) != 0))
            throw_win32("SetSecurityDescriptorDacl", GetLastError(), path);
        constexpr SECURITY_DESCRIPTOR_CONTROL inheritance_bits =
            SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED | SE_DACL_AUTO_INHERIT_REQ;
        if (!SetSecurityDescriptorControl(&descriptor, inheritance_bits,
                (control & SE_DACL_PROTECTED)
                    | SE_DACL_AUTO_INHERITED | SE_DACL_AUTO_INHERIT_REQ))
            throw_win32("SetSecurityDescriptorControl", GetLastError(), path);

        // Updating one object prevents OS-side recursive propagation from
        // exceeding the batch limit. Use modern inheritance for future children
        // while retaining each object's existing protected/unprotected state.
        if (!SetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, &descriptor))
            throw_win32("SetFileSecurityW", GetLastError(), path);
    }
}

