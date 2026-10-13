#pragma once

#include <computer_use>
#include <exception>
#include <stdexcept>
#include <string_view>
#include <system_error>
#include <typeinfo>

namespace computer_use::detail
{
    class ErrorException final : public std::runtime_error
    {
        Error error_;
    public:
        explicit ErrorException(Error error)
            : std::runtime_error(error.message), error_(std::move(error)) {}
        const Error& original() const noexcept { return error_; }
    };

    inline Error error(std::string_view operation, std::string_view type,
        std::string message, nlohmann::json context = nullptr)
    {
        Error result{"computer_use", std::string(operation), std::string(type),
            std::move(message), {}, {}};
        if (!context.is_null()) result.data.push_back(std::move(context));
        return result;
    }

    inline Error os_error(std::string_view operation, const char* api,
        std::uint32_t code, std::string_view category)
    {
        return error(operation, "system_error", std::string(api) + " failed",
            {{"api", api}, {"code", code}, {"category", category}});
    }

    inline Error exception_error(std::string_view operation)
    {
        try { throw; }
        catch (const ErrorException& ex) { return ex.original(); }
        catch (const std::system_error& ex)
        {
            return error(operation, "system_error", ex.what(),
                {{"code", ex.code().value()}, {"category", ex.code().category().name()},
                 {"exception_type", typeid(ex).name()}});
        }
        catch (const nlohmann::json::exception& ex)
        {
            return error(operation, "protocol_error", ex.what(),
                {{"id", ex.id}, {"exception_type", typeid(ex).name()}});
        }
        catch (const std::exception& ex)
        {
            return error(operation, "exception", ex.what(),
                {{"exception_type", typeid(ex).name()}});
        }
        catch (...)
        {
            return error(operation, "exception", "Unknown native exception");
        }
    }
}
