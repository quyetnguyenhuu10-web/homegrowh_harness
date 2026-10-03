#include "acl_object.h"
#include "error.h"

#include <Aclapi.h>
#include <utility>

namespace sandbox::detail::filesystem::windows
{
    acl_object::~acl_object()
    {
        (void)close();
    }

    Result<void> acl_object::open()
    {
        handle_ = CreateFileW(
            path_.c_str(),
            READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            nullptr);
        if (handle_ == INVALID_HANDLE_VALUE)
        {
            const DWORD code = GetLastError();
            handle_ = nullptr;
            return Result<void>::failure(win32_error("CreateFileW", code, path_));
        }
        return Result<void>::success();
    }

    Result<void> acl_object::inspect()
    {
        if (!GetFileInformationByHandle(handle_, &information_))
            return Result<void>::failure(
                win32_error("GetFileInformationByHandle", GetLastError(), path_));

        const bool reparse =
            (information_.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        if (reparse || (!directory() && information_.nNumberOfLinks > 1))
        {
            return Result<void>::failure(sandbox::detail::make_error(
                "inspect_filesystem_object",
                "unsupported_path",
                reparse
                    ? "reparse points are not supported"
                    : "hard-linked files are not supported",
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
                    win32_error("LocalFree(security descriptor)", GetLastError(), path_));
            }
        }

        const DWORD code = GetSecurityInfo(
            handle_,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            nullptr,
            nullptr,
            &dacl_,
            nullptr,
            &descriptor_);
        if (code != ERROR_SUCCESS)
            return Result<void>::failure(win32_error("GetSecurityInfo", code, path_));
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
                errors.push_back(sandbox::detail::make_native_error(
                    "LocalFree", GetLastError(), path_));
            }
        }
        if (handle_ != nullptr)
        {
            HANDLE handle = std::exchange(handle_, nullptr);
            if (!CloseHandle(handle))
            {
                errors.push_back(sandbox::detail::make_native_error(
                    "CloseHandle", GetLastError(), path_));
            }
        }
        if (errors.empty()) return std::nullopt;
        if (errors.size() == 1) return std::move(errors.front());
        return sandbox::detail::make_error(
            "close_acl_object",
            "operation_failed",
            "filesystem object cleanup failed",
            nullptr,
            std::move(errors));
    }
}