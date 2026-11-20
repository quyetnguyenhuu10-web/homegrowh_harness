#include "error.shared_leaf.h"

#include <utility>

namespace message_hub::detail
{
Error failure(std::string operation, std::string type, std::string message, std::vector<DataValue> data,
              std::vector<Error> causes)
{
    return {"message_hub",      std::move(operation), std::move(type),
            std::move(message), std::move(data),      std::move(causes)};
}

Error system_failure(std::string operation, std::string api, std::int64_t code)
{
    // Function argument evaluation order is unspecified. Build the message
    // before transferring the API name to the diagnostic data object.
    const auto message = api + " failed";
    return failure(std::move(operation), "system_error", message,
                   {{{"api", std::move(api)}, {"code", code}, {"category", std::string("system")}}});
}
} // namespace message_hub::detail
