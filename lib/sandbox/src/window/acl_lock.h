#pragma once
#include <registry.h>
#include "../error_schema.h"
#include <string>
#include <utility>

namespace sandbox::detail::filesystem::windows
{
    inline constexpr std::wstring_view acl_mutex_name = L"Local\\Sandbox.FilesystemAcl";

    class acl_lock final
    {
    public:
        explicit acl_lock(std::wstring_view capability_sid = {});
        acl_lock(const acl_lock&) = delete;
        acl_lock& operator=(const acl_lock&) = delete;
        ~acl_lock();
        std::optional<Error> close();
    private:
        void* handle_ = nullptr;
        std::wstring name_;
    };

    inline void merge_final_error(std::optional<Error>& destination, Error&& error)
    {
        if (!destination) { destination = std::move(error); return; }
        std::vector<Error> causes;
        causes.push_back(std::move(*destination));
        causes.push_back(std::move(error));
        destination = sandbox::detail::make_error("filesystem_acl", "operation_failed",
            "multiple filesystem operations failed", nullptr, std::move(causes));
    }

    template <typename Result, typename Action>
    bool with_acl_lock(const std::filesystem::path& path, Result& result,
        std::wstring_view sid, Action&& action)
    {
        bool success = false;
        try
        {
            acl_lock lock(sid);
            try { success = action(); }
            catch (...) { result.path_errors.push_back({path,
                sandbox::detail::capture_exception("filesystem", std::current_exception())}); }
            if (auto error = lock.close())
                merge_final_error(result.final_error, std::move(*error));
        }
        catch (...) { result.path_errors.push_back({path,
            sandbox::detail::capture_exception("filesystem", std::current_exception())}); }
        return success && !result.final_error;
    }
}

