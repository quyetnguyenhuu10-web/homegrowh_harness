#pragma once
#include <filesystem>
#include <system_error>
#ifdef _WIN32
#include "window/error.h"
#include "window/raii.h"
#include <winioctl.h>
#include <cstring>
#include <vector>
#endif

namespace sandbox_test
{
    inline void directory_link(const std::filesystem::path& target, const std::filesystem::path& link)
    {
#ifdef _WIN32
        namespace windows = sandbox::detail::filesystem::windows;
        std::filesystem::create_directory(link);
        auto handle = sandbox::detail::process::windows::own_handle(CreateFileW(link.c_str(),
            GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
            OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr));
        if (handle.get() == INVALID_HANDLE_VALUE)
            windows::throw_win32("CreateFileW(junction)", GetLastError(), link);
        const auto absolute = std::filesystem::absolute(target).native();
        const auto substitute = std::wstring(L"\\??\\") + absolute;
        struct mount_point
        {
            DWORD tag;
            WORD length, reserved, substitute_offset, substitute_length, print_offset, print_length;
        };
        static_assert(sizeof(mount_point) == 16);
        const auto name_bytes = (substitute.size() + absolute.size() + 2) * sizeof(wchar_t);
        std::vector<unsigned char> bytes(sizeof(mount_point) + name_bytes, 0);
        auto* header = reinterpret_cast<mount_point*>(bytes.data());
        header->tag = IO_REPARSE_TAG_MOUNT_POINT;
        header->length = static_cast<WORD>(bytes.size() - 8);
        header->substitute_length = static_cast<WORD>(substitute.size() * sizeof(wchar_t));
        header->print_offset = static_cast<WORD>((substitute.size() + 1) * sizeof(wchar_t));
        header->print_length = static_cast<WORD>(absolute.size() * sizeof(wchar_t));
        auto* names = bytes.data() + sizeof(mount_point);
        std::memcpy(names, substitute.data(), header->substitute_length);
        std::memcpy(names + header->print_offset, absolute.data(), header->print_length);
        DWORD returned = 0;
        if (!DeviceIoControl(handle.get(), FSCTL_SET_REPARSE_POINT, bytes.data(),
                static_cast<DWORD>(bytes.size()), nullptr, 0, &returned, nullptr))
            windows::throw_win32("DeviceIoControl(FSCTL_SET_REPARSE_POINT)", GetLastError(), link);
        if (!CloseHandle(handle.release())) windows::throw_win32("CloseHandle(junction)", GetLastError(), link);
#else
        std::filesystem::create_directory_symlink(target, link);
#endif
    }

    inline bool file_link(const std::filesystem::path& target, const std::filesystem::path& link)
    {
#ifdef _WIN32
        if (!CreateSymbolicLinkW(link.c_str(), target.c_str(), SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE))
        {
            const DWORD code = GetLastError();
            if (code == ERROR_PRIVILEGE_NOT_HELD) return false;
            sandbox::detail::filesystem::windows::throw_win32("CreateSymbolicLinkW", code, link);
        }
#else
        std::filesystem::create_symlink(target, link);
#endif
        return true;
    }
}
