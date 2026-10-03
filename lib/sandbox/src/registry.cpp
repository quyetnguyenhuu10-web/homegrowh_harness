#include <registry.h>
#include "error_schema.h"
#include "filesystem_access.h"

namespace sandbox
{
    registry_result registry(const registry_request& request, registry_mode mode)
    {
        try
        {
            if (mode != registry_mode::refresh && mode != registry_mode::reconcile)
                detail::throw_error(detail::make_error("registry", "invalid_argument",
                    "unknown filesystem registration mode", {{"mode", static_cast<unsigned int>(mode)}}));
            return detail::filesystem::apply_permissions(request, mode);
        }
        catch (...)
        {
            registry_result result;
            result.final_error = detail::capture_exception("registry", std::current_exception());
            return result;
        }
    }
}
