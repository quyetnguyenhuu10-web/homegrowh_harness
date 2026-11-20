#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "acl_lock.h"

#include <Windows.h>

namespace sandbox::detail::filesystem::windows
{
    namespace
    {
        inline constexpr DWORD registry_lock_timeout_ms = SANDBOX_REGISTRY_LOCK_TIMEOUT_MS;
    }
    Result<void> acl_lock::acquire(std::wstring_view capability_sid)
    {
        name_ = acl_mutex_name;
        if (!capability_sid.empty())
        {
            name_ += L".Capability.";
            name_ += capability_sid;
        }

        HANDLE handle = CreateMutexW(nullptr, FALSE, name_.c_str());
        if (handle == nullptr)
        {
            return Result<void>::failure(sandbox::detail::make_native_error(
                "CreateMutexW", GetLastError()));
        }
        handle_ = handle;

        const DWORD wait = WaitForSingleObject(
            handle,
            registry_lock_timeout_ms);
        if (wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED)
            return Result<void>::success();

        Error failure = wait == WAIT_FAILED
            ? sandbox::detail::make_native_error(
                "WaitForSingleObject", GetLastError())
            : sandbox::detail::make_error(
                "acquire_acl_lock",
                wait == WAIT_TIMEOUT ? "timeout" : "operation_failed",
                wait == WAIT_TIMEOUT
                    ? "sandbox ACL lock acquisition timed out"
                    : "unexpected ACL lock wait result");
        failure.data.push_back({
            {"api", "WaitForSingleObject"},
            {"mutex", sandbox::detail::error_path_text(std::filesystem::path(name_))},
            {"timeout_ms", registry_lock_timeout_ms},
            {"wait_result", wait},
        });

        handle_ = nullptr;
        if (!CloseHandle(handle))
        {
            std::vector<Error> causes;
            causes.push_back(std::move(failure));
            causes.push_back(sandbox::detail::make_native_error(
                "CloseHandle", GetLastError()));
            return Result<void>::failure(sandbox::detail::make_error(
                "acquire_acl_lock",
                "operation_failed",
                "ACL lock acquisition and cleanup failed",
                nullptr,
                std::move(causes)));
        }
        return Result<void>::failure(std::move(failure));
    }

    acl_lock::~acl_lock()
    {
        (void)close();
    }

    std::optional<Error> acl_lock::close()
    {
        if (handle_ == nullptr) return std::nullopt;
        HANDLE handle = static_cast<HANDLE>(std::exchange(handle_, nullptr));
        std::vector<Error> errors;
        if (!ReleaseMutex(handle))
        {
            errors.push_back(sandbox::detail::make_native_error(
                "ReleaseMutex", GetLastError()));
        }
        if (!CloseHandle(handle))
        {
            errors.push_back(sandbox::detail::make_native_error(
                "CloseHandle", GetLastError()));
        }
        if (errors.empty()) return std::nullopt;
        if (errors.size() == 1) return std::move(errors.front());
        return sandbox::detail::make_error(
            "close_acl_lock",
            "operation_failed",
            "ACL lock cleanup failed",
            nullptr,
            std::move(errors));
    }
}
