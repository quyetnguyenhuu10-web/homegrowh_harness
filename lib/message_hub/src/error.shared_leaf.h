#pragma once
#include <message_hub/message_hub.h>

namespace message_hub::detail {
inline Error failure(std::string operation, std::string type, std::string message,
                     std::vector<DataValue> data = {}, std::vector<Error> causes = {}) {
    return {"message_hub", std::move(operation), std::move(type),
            std::move(message), std::move(data), std::move(causes)};
}
inline Error system_failure(std::string operation, std::string api, std::int64_t code) {
    // Function argument evaluation order is unspecified. Build the message
    // before transferring the API name to the diagnostic data object.
    const auto message = api + " failed";
    return failure(std::move(operation), "system_error", message,
                   {{{"api", std::move(api)}, {"code", code}, {"category", std::string("system")}}});
}
} // namespace message_hub::detail
