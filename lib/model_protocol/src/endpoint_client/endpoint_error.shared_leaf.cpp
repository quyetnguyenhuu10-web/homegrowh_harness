#include "endpoint_error.shared_leaf.h"
// @shared-leaf-reason: Independent HTTP/SSE parsing and endpoint request leaves preserve the same structured
// native, JSON and exception causes before returning to the Public model protocol.
// @shared-leaf-alternatives: Reconstructing errors in Public would discard API-local exception and parse
// facts; duplicating translators in endpoint leaves risks inconsistent six-field results.

#include <new>
#include <system_error>
#include <typeinfo>

namespace model_protocol::endpoint_client::error_detail
{
Error make_error(std::string_view operation, std::string_view type, std::string_view message,
                 nlohmann::json::array_t data)
{
    return {"model_protocol",     std::string(operation), std::string(type),
            std::string(message), std::move(data),        {}};
}

Error capture_exception(std::exception_ptr exception, std::string_view operation,
                        nlohmann::json::array_t data)
{
    try
    {
        if (exception)
            std::rethrow_exception(exception);
    }
    catch (Error& original)
    {
        return std::move(original);
    }
    catch (const nlohmann::json::exception& error)
    {
        nlohmann::json detail = {
            {"category", "nlohmann_json"}, {"code", error.id}, {"exception_type", typeid(error).name()}};
        if (const auto* parse = dynamic_cast<const nlohmann::json::parse_error*>(&error))
        {
            detail["byte"] = parse->byte;
        }
        data.push_back(std::move(detail));
        return make_error(operation, "protocol_error", error.what(), std::move(data));
    }
    catch (const std::system_error& error)
    {
        data.push_back({{"code", error.code().value()},
                        {"category", error.code().category().name()},
                        {"exception_type", typeid(error).name()}});
        return make_error(operation, "system_error", error.what(), std::move(data));
    }
    catch (const std::bad_alloc& error)
    {
        data.push_back({{"exception_type", typeid(error).name()}});
        return make_error(operation, "resource_error", error.what(), std::move(data));
    }
    catch (const std::exception& error)
    {
        data.push_back({{"exception_type", typeid(error).name()}});
        return make_error(operation, "exception_error", error.what(), std::move(data));
    }
    catch (...)
    {
        data.push_back({{"exception_type", "unknown"}});
        return make_error(operation, "exception_error", "Non-standard exception", std::move(data));
    }
    return make_error(operation, "invalid_state", "No captured exception", std::move(data));
}
} // namespace model_protocol::endpoint_client::error_detail
