#include "apply_access.h"

#include "filesystem_access.h"
#include "../error/error_schema.h"

#include <utility>
#include <vector>

namespace sandbox
{
    namespace
    {
        Error apply_failure(
            std::string message,
            std::vector<Error> causes)
        {
            return detail::make_error(
                "apply_access",
                "operation_failed",
                std::move(message),
                nullptr,
                std::move(causes));
        }

        std::vector<Error> registry_errors(const registry_result& result)
        {
            std::vector<Error> errors;
            errors.reserve(
                result.path_errors.size()
                + (result.final_error.has_value() ? 1u : 0u));

            if (result.final_error)
                errors.push_back(*result.final_error);

            for (const registry_path_error& path_error : result.path_errors)
                errors.push_back(path_error.error);

            return errors;
        }

        Result<void> validate_access(
            const std::filesystem::path& workspace_path,
            filesystem_access access)
        {
            if (access == filesystem_access::none)
                return Result<void>::success();

            if (access != filesystem_access::read_only
                && access != filesystem_access::read_write)
            {
                return Result<void>::failure(detail::make_error(
                    "apply_access",
                    "invalid_argument",
                    "workspace filesystem access is invalid",
                    {{"access", static_cast<std::uint32_t>(access)}}));
            }

            if (workspace_path.empty())
            {
                return Result<void>::failure(detail::make_error(
                    "apply_access",
                    "invalid_argument",
                    "workspace path must not be empty"));
            }
            return Result<void>::success();
        }
    }

    Result<apply_access_result> apply_access(
        const std::filesystem::path& workspace_path,
        sandbox::filesystem_access access,
        bool apply,
        sandbox::registry_mode mode,
        bool traverse_ancestors)
    {
        auto valid = validate_access(workspace_path, access);
        if (valid.error)
            return Result<apply_access_result>::failure(std::move(*valid.error));

        if (access == filesystem_access::none)
        {
            apply_access_result result{sandbox::config{}, {}};
            return Result<apply_access_result>::success(std::move(result));
        }

        sandbox::config filesystem(workspace_path, access);
        if (filesystem.error())
            return Result<apply_access_result>::failure(Error(*filesystem.error()));

        registry_result registration = apply
            ? registry(registry_request{workspace_path, access, traverse_ancestors}, mode)
            : detail::filesystem::reuse_permissions(
                registry_request{workspace_path, access, traverse_ancestors});

        if (registration.final_error)
        {
            return Result<apply_access_result>::failure(apply_failure(
                apply
                    ? "applying workspace filesystem access failed"
                    : "reusing workspace filesystem access failed",
                {std::move(*registration.final_error)}));
        }

        if (!registration.registered)
        {
            std::vector<Error> errors = registry_errors(registration);
            if (!errors.empty())
            {
                return Result<apply_access_result>::failure(apply_failure(
                    apply
                        ? "applying workspace filesystem access failed"
                        : "reusing workspace filesystem access failed",
                    std::move(errors)));
            }
            return Result<apply_access_result>::failure(detail::make_error(
                "apply_access",
                "operation_failed",
                apply
                    ? "workspace filesystem access was not registered"
                    : "workspace filesystem access was not reusable",
                {{"path", detail::error_path_text(workspace_path)}}));
        }

        Result<void> used = filesystem.use(registration);
        if (used.error)
        {
            return Result<apply_access_result>::failure(apply_failure(
                "binding workspace filesystem access failed",
                {std::move(*used.error)}));
        }

        std::vector<access_path_error> path_errors;
        path_errors.reserve(registration.path_errors.size());
        for (auto& path_error : registration.path_errors)
        {
            path_errors.push_back({
                std::move(path_error.path),
                std::move(path_error.error)});
        }

        apply_access_result result{
            std::move(filesystem),
            std::move(path_errors)};
        return Result<apply_access_result>::success(std::move(result));
    }
}
