#include "registration.h"
#include <error/error.h>
#include "runtime_requirements.h"

namespace sessions::detail
{
    void require_registration(const sandbox::registry_result& result)
    {
        std::vector<Error> errors;
        if (result.final_error) errors.push_back(convert_error<Error>(*result.final_error));
        for (const auto& item : result.path_errors)
            errors.push_back(convert_error<Error>(item.error));
        if (errors.size() == 1) throw ErrorException(std::move(errors.front()));
        if (!errors.empty()) throw ErrorException(Error{"sessions", "register_permissions",
            "dependency_error", "Filesystem registration failed", {}, std::move(errors)});
    }

}

namespace sessions
{
    void register_runtime_permissions(SessionConfig& config)
    {
        auto requirements = detail::load_runtime_requirements(config.settings_path);
        for (const auto& request : requirements.registrations)
        {
            auto registered = sandbox::registry(request, requirements.registry_mode);
            detail::require_registration(registered);
            auto used = requirements.permissions.use(registered);
            if (used.error) throw ErrorException(detail::convert_error<Error>(std::move(*used.error)));
        }
        config.runtime_config = std::move(requirements.permissions);
    }

}
