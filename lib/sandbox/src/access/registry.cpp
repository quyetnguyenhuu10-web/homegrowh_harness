#include "registry.h"
#include "../error/error_schema.h"
#include "filesystem_access.h"

namespace sandbox
{
    registry_result registry(const registry_request& request, registry_mode mode)
    {
        if (request.access != filesystem_access::read_only
            && request.access != filesystem_access::read_write)
        {
            registry_result result;
            result.final_error = detail::make_error(
                "registry",
                "invalid_argument",
                "registry filesystem access must be read_only or read_write",
                {{"access", static_cast<std::uint32_t>(request.access)}});
            return result;
        }
        return detail::filesystem::apply_permissions(request, mode);
    }
}
