#include "error.shared_leaf.h"
// @shared-leaf-reason: Independent lock acquisition, release and platform leaves must produce one canonical
// six-field failure envelope retaining native codes and exception categories.
// @shared-leaf-alternatives: Centralizing conversion only in Public would lose original OS facts before each
// leaf returns; duplicating builders in platform leaves risks divergent error data and causes.

#include <system_error>
#include <typeinfo>
#include <utility>

namespace file_lock::detail
{
Error error(std::string_view operation, std::string_view type, std::string message, nlohmann::json context)
{
    Error result{"file_lock", std::string(operation), std::string(type), std::move(message), {}, {}};
    if (!context.is_null())
        result.data.push_back(std::move(context));
    return result;
}

Error system_error(std::string_view operation, const char* api, int code, std::string message,
                   const std::string& path, const char* category)
{
    return error(operation, "system_error", std::move(message),
                 {{"api", api}, {"path", path}, {"code", code}, {"category", category}});
}

Error exception_error(std::string_view operation, const std::exception& ex)
{
    nlohmann::json context = {{"exception_type", typeid(ex).name()}};
    if (const auto* system = dynamic_cast<const std::system_error*>(&ex))
    {
        context["code"] = system->code().value();
        context["category"] = system->code().category().name();
        return error(operation, "system_error", ex.what(), std::move(context));
    }
    if (const auto* json = dynamic_cast<const nlohmann::json::exception*>(&ex))
    {
        context["id"] = json->id;
        if (const auto* parse = dynamic_cast<const nlohmann::json::parse_error*>(json))
            context["byte"] = parse->byte;
        return error(operation, "protocol_error", ex.what(), std::move(context));
    }
    return error(operation, "exception", ex.what(), std::move(context));
}
} // namespace file_lock::detail
