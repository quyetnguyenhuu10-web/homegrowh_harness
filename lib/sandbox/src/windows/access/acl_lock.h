#pragma once
#include "../../access/registry.h"
#include "../../error/error_schema.h"

#include <string>
#include <utility>

namespace sandbox::detail::filesystem::windows
{
    inline constexpr std::wstring_view acl_mutex_name = L"Local\\Sandbox.FilesystemAcl";

    class acl_lock final
    {
    public:
        acl_lock() = default;
        acl_lock(const acl_lock&) = delete;
        acl_lock& operator=(const acl_lock&) = delete;
        ~acl_lock();

        [[nodiscard]] Result<void> acquire(
            std::wstring_view capability_sid = {});
        [[nodiscard]] std::optional<Error> close();

    private:
        void* handle_ = nullptr;
        std::wstring name_;
    };

    inline void merge_final_error(
        std::optional<Error>& destination,
        Error error)
    {
        sandbox::detail::merge_error(
            destination,
            std::move(error),
            "filesystem_acl",
            "multiple filesystem operations failed");
    }

    template <typename RegistryResult, typename Action>
    bool with_acl_lock(
        const std::filesystem::path& path,
        RegistryResult& result,
        std::wstring_view sid,
        Action&& action)
    {
        acl_lock lock;
        auto acquired = lock.acquire(sid);
        if (acquired.error)
        {
            result.path_errors.push_back({path, std::move(*acquired.error)});
            return false;
        }

        bool success = false;
        auto action_result = action();
        if (action_result.error)
            result.path_errors.push_back({path, std::move(*action_result.error)});
        else
            success = *action_result.value;

        if (auto error = lock.close())
            merge_final_error(result.final_error, std::move(*error));
        return success && !result.final_error;
    }
}