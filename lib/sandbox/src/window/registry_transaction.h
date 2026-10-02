#pragma once

#include "state.h"
#include "../error_schema.h"

#include <utility>

namespace sandbox::detail::filesystem::windows
{
    inline void merge_final_error(std::optional<Error>& destination, Error error)
    {
        if (!destination)
        {
            destination = std::move(error);
            return;
        }
        std::vector<Error> causes;
        causes.push_back(std::move(*destination));
        causes.push_back(std::move(error));
        destination = sandbox::detail::make_error(
            "filesystem_registry", "operation_failed",
            "multiple filesystem registry operations failed", nullptr, std::move(causes));
    }

    inline bool commit_state(
        const std::filesystem::path& path, const registry_state& state,
        std::optional<Error>& final_error)
    {
        try
        {
            save_registry_state(path, state);
            return true;
        }
        catch (...)
        {
            merge_final_error(final_error,
                sandbox::detail::capture_exception("filesystem", std::current_exception()));
            return false;
        }
    }

    template <typename Result, typename Action>
    bool with_registry_lock(
        const std::filesystem::path& path, Result& result,
        std::wstring_view capability_sid, Action&& action)
    {
        bool success = false;
        try
        {
            registry_state_lock lock(capability_sid);
            try
            {
                success = action();
            }
            catch (...)
            {
                result.path_errors.push_back({path, sandbox::detail::capture_exception(
                    "filesystem", std::current_exception())});
            }
            if (auto error = lock.close())
                merge_final_error(result.final_error, std::move(*error));
        }
        catch (...)
        {
            result.path_errors.push_back({path, sandbox::detail::capture_exception(
                "filesystem", std::current_exception())});
        }
        return success && !result.final_error;
    }

    template <typename Result, typename Action>
    bool with_registry_state(
        const std::filesystem::path& path, const std::filesystem::path& state_path,
        Result& result, Action&& action)
    {
        return with_registry_lock(path, result, {}, [&]
        {
            // Reload after every acquisition; another capability may have
            // committed changes while this transaction was between batches.
            registry_state state = load_registry_state(state_path);
            return action(state);
        });
    }
}
