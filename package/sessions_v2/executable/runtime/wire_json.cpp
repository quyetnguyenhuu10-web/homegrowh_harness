#include "wire_json.h"
#include <session_v2>
#include <error/error.shared_leaf.h>

#include <utility>

namespace sessions_v2_runtime
{
    namespace
    {
        sessions_v2::Error runtime_error(
            std::exception_ptr error, std::string_view operation)
        {
            if (error == nullptr)
                return sessions_v2::detail::exception_error(operation, error, "session_runtime");

            try
            {
                std::rethrow_exception(error);
            }
            catch (const std::exception& exception)
            {
                return sessions_v2::detail::exception_error(operation, exception, "session_runtime",
                    [operation](std::exception_ptr nested)
                    {
                        return runtime_error(std::move(nested), operation);
                    });
            }
            catch (...)
            {
                return sessions_v2::detail::exception_error(operation, error, "session_runtime");
            }
        }

    }

    const char* provider_name(sessions_v2::TransportProvider value) noexcept
    {
        switch (value)
        {
            case sessions_v2::TransportProvider::openai:
                return "openai";
            case sessions_v2::TransportProvider::deepseek:
                return "deepseek";
            case sessions_v2::TransportProvider::bonsai:
                return "bonsai";
        }
        return "unknown";
    }

    const char* session_state_name(
        sessions_v2::SessionState state) noexcept
    {
        switch (state)
        {
            case sessions_v2::SessionState::request:
                return "request";
            case sessions_v2::SessionState::finished:
                return "finished";
            case sessions_v2::SessionState::closed:
                return "closed";
            case sessions_v2::SessionState::streaming:
                return "streaming";
        }
        return "unknown";
    }

    nlohmann::json usage_json(
        const sessions_v2::RequestUsage& usage)
    {
        // The configured usage DSL owns provider fields and arithmetic.
        return usage;
    }

    nlohmann::json error_json(
        std::exception_ptr error, std::string_view operation)
    {
        return runtime_error(std::move(error), operation);
    }
}
