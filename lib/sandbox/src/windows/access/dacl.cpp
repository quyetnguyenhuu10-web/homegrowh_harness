#include "dacl.h"

#include "error.h"
#include "acl_policy.h"

#include <cstring>

namespace sandbox::detail::filesystem::windows
{
    Result<std::vector<unsigned char>> without_capability_sid(
        const std::filesystem::path& path,
        PACL original,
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
                    win32_error("GetAce", GetLastError(), path));
            }
            auto ace = read_capability_ace(path, raw);
            if (ace.error)
                return Result<std::vector<unsigned char>>::failure(
                    std::move(*ace.error));
            if (*ace.value
                && EqualSid((*ace.value)->sid, sid)
                && !DeleteAce(acl, index - 1))
            {
                return Result<std::vector<unsigned char>>::failure(
                    win32_error("DeleteAce", GetLastError(), path));
            }
        }
        return Result<std::vector<unsigned char>>::success(std::move(storage));
    }

    Result<void> write_object_dacl(
        const std::filesystem::path& path,
        PACL dacl,
        PSECURITY_DESCRIPTOR original)
    {
        SECURITY_DESCRIPTOR_CONTROL control = 0;
        DWORD revision = 0;
        if (!GetSecurityDescriptorControl(original, &control, &revision))
            return Result<void>::failure(
                win32_error("GetSecurityDescriptorControl", GetLastError(), path));

        SECURITY_DESCRIPTOR descriptor{};
        if (!InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION))
            return Result<void>::failure(
                win32_error("InitializeSecurityDescriptor", GetLastError(), path));

        if (!SetSecurityDescriptorDacl(
                &descriptor,
                TRUE,
                dacl,
                (control & SE_DACL_DEFAULTED) != 0))
        {
            return Result<void>::failure(
                win32_error("SetSecurityDescriptorDacl", GetLastError(), path));
        }

        constexpr SECURITY_DESCRIPTOR_CONTROL inheritance_bits =
            SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED | SE_DACL_AUTO_INHERIT_REQ;
        if (!SetSecurityDescriptorControl(
                &descriptor,
                inheritance_bits,
                (control & SE_DACL_PROTECTED)
                    | SE_DACL_AUTO_INHERITED | SE_DACL_AUTO_INHERIT_REQ))
        {
            return Result<void>::failure(
                win32_error("SetSecurityDescriptorControl", GetLastError(), path));
        }

        if (!SetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, &descriptor))
            return Result<void>::failure(
                win32_error("SetFileSecurityW", GetLastError(), path));

        return Result<void>::success();
    }
}