#include "acl_update.h"

#include "error.h"

#include <Aclapi.h>

#include <vector>

namespace sandbox::detail::filesystem::windows
{
    namespace
    {
        void update_object_dacl(
            const std::filesystem::path& path,
            PACL dacl)
        {
            DWORD size = 0;
            if (!GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, nullptr, 0, &size))
            {
                const DWORD code = GetLastError();
                if (code != ERROR_INSUFFICIENT_BUFFER)
                    throw_win32("GetFileSecurityW(size)", code, path);
            }
            std::vector<unsigned char> storage(size);
            if (!GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, storage.data(), size, &size))
                throw_win32("GetFileSecurityW", GetLastError(), path);

            SECURITY_DESCRIPTOR_CONTROL control = 0;
            DWORD revision = 0;
            if (!GetSecurityDescriptorControl(storage.data(), &control, &revision))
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
                    control & inheritance_bits))
                throw_win32("SetSecurityDescriptorControl", GetLastError(), path);

            // This legacy file API deliberately updates only the named object.
            // SetNamedSecurityInfo/SetSecurityInfo propagate existing inheritable
            // ACEs to descendants; even a non-inheritable parent grant can walk
            // an entire user profile. Preserve the existing inheritance controls
            // rather than protecting the DACL to suppress that propagation.
            if (!SetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, &descriptor))
                throw_win32("SetFileSecurityW", GetLastError(), path);
        }
    }

    std::optional<Error> update_dacl(
        const std::filesystem::path& path,
        PACL dacl,
        acl_update_scope scope)
    {
        try
        {
            if (scope == acl_update_scope::tree)
            {
                const DWORD result = SetNamedSecurityInfoW(
                    const_cast<LPWSTR>(path.c_str()),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    nullptr,
                    nullptr,
                    dacl,
                    nullptr);
                if (result != ERROR_SUCCESS)
                    return sandbox::detail::make_native_error(
                        "SetNamedSecurityInfoW", result, path);
            }
            else
            {
                update_object_dacl(path, dacl);
            }
            return std::nullopt;
        }
        catch (...)
        {
            return sandbox::detail::capture_exception(
                "update_dacl", std::current_exception());
        }
    }
}
