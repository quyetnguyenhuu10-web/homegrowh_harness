#pragma once

// @shared-leaf-reason: All independent validation, registry and mailbox leaves must preserve one exact
// exception-to-Error translation.
// @shared-leaf-alternatives: Moving the exception boundary to Public would allow leaf exceptions to bypass
// the per-operation Error contract.
#include "../../include/event_port_error.contract.h"

#include <exception>
#include <utility>

namespace event_port::detail
{
Error exception_error(const char* operation, const std::exception& exception);

template <typename T, typename Function> Result<T> guard(const char* operation, Function&& function)
{
    try
    {
        return std::forward<Function>(function)();
    }
    catch (const std::exception& exception)
    {
        return Result<T>::failure(exception_error(operation, exception));
    }
    catch (...)
    {
        return Result<T>::failure(Error{"event_port", operation, "unknown_exception", "", {}, {}});
    }
}

Error context_error(const char* operation, const char* type, const char* message,
                    nlohmann::json::array_t&& data, Error&& cause);
} // namespace event_port::detail
