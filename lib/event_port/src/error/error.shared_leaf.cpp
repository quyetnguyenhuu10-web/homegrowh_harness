#include "error.shared_leaf.h"

#include <new>
#include <system_error>
#include <typeinfo>
#include <utility>
#include <vector>

namespace event_port::detail
{
Error exception_error(const char* operation, const std::exception& exception)
{
    nlohmann::json payload = {{"exception_type", typeid(exception).name()}};
    const char* type = "exception";
    if (const auto* system = dynamic_cast<const std::system_error*>(&exception))
    {
        type = "system_error";
        payload["code"] = system->code().value();
        payload["category"] = system->code().category().name();
    }
    else if (dynamic_cast<const std::bad_alloc*>(&exception) != nullptr)
    {
        type = "allocation_error";
    }
    else if (const auto* json = dynamic_cast<const nlohmann::json::exception*>(&exception))
    {
        type = "json_error";
        payload["exception_id"] = json->id;
    }
    return {"event_port", operation, type, exception.what(), {std::move(payload)}, {}};
}

Error context_error(const char* operation, const char* type, const char* message,
                    nlohmann::json::array_t&& data, Error&& cause)
{
    std::vector<Error> causes;
    causes.emplace_back(std::move(cause));
    return {"event_port", operation, type, message, std::move(data), std::move(causes)};
}
} // namespace event_port::detail
