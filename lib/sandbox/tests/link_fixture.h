#pragma once

#include <sandbox>
#include "error/error_schema.h"

#include <filesystem>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include "windows/process/raii.h"
#include <winioctl.h>
#include <cstring>
#include <vector>
#endif

namespace sandbox_test
{
    inline sandbox::Result<void> directory_link(
        const std::filesystem::path& target,
        const std::filesystem::path& link)
    {
#ifdef _WIN32
        std::error_code fs_error;
        std::filesystem::create_directory(link, fs_error);
        if (fs_error)
        {
            return sandbox::Result<void>::failure(
                sandbox::detail::make_system_error(
                    "create_directory(junction)", fs_error, link));
        }

        auto handle = sandbox::detail::process::windows::own_handle(CreateFileW(
            link.c_str(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            nullptr));
        if (handle.get() == INVALID_HANDLE_VALUE)
        {
            return sandbox::Result<void>::failure(
                sandbox::detail::make_native_error(
                    "CreateFileW(junction)", GetLastError(), link));
        }

        const auto absolute = std::filesystem::absolute(target, fs_error).native();
        if (fs_error)
        {
            return sandbox::Result<void>::failure(
                sandbox::detail::make_system_error(
                    "absolute(junction target)", fs_error, target));
        }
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
        if (!DeviceIoControl(
                handle.get(),
                FSCTL_SET_REPARSE_POINT,
                bytes.data(),
                static_cast<DWORD>(bytes.size()),
                nullptr,
                0,
                &returned,
                nullptr))
        {
            return sandbox::Result<void>::failure(
                sandbox::detail::make_native_error(
                    "DeviceIoControl(FSCTL_SET_REPARSE_POINT)",
                    GetLastError(),
                    link));
        }
        if (!CloseHandle(handle.release()))
        {
            return sandbox::Result<void>::failure(
                sandbox::detail::make_native_error(
                    "CloseHandle(junction)", GetLastError(), link));
        }
#else
        std::error_code fs_error;
        std::filesystem::create_directory_symlink(target, link, fs_error);
        if (fs_error)
        {
            return sandbox::Result<void>::failure(
                sandbox::detail::make_system_error(
                    "create_directory_symlink", fs_error, link));
        }
#endif
        return sandbox::Result<void>::success();
    }

    inline sandbox::Result<bool> file_link(
        const std::filesystem::path& target,
        const std::filesystem::path& link)
    {
#ifdef _WIN32
        if (!CreateSymbolicLinkW(
                link.c_str(),
                target.c_str(),
                SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE))
        {
            const DWORD code = GetLastError();
            if (code == ERROR_PRIVILEGE_NOT_HELD)
            {
                bool created = false;
                return sandbox::Result<bool>::success(std::move(created));
            }
            return sandbox::Result<bool>::failure(
                sandbox::detail::make_native_error(
                    "CreateSymbolicLinkW", code, link));
        }
#else
        std::error_code fs_error;
        std::filesystem::create_symlink(target, link, fs_error);
        if (fs_error)
        {
            return sandbox::Result<bool>::failure(
                sandbox::detail::make_system_error(
                    "create_symlink", fs_error, link));
        }
#endif
        bool created = true;
        return sandbox::Result<bool>::success(std::move(created));
    }
}