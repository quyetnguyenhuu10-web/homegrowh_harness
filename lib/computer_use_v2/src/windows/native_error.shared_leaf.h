#pragma once

// @shared-leaf-reason: Preserves unified Win32/native error data schema across independent OS leaves without cross-leaf coupling.
// @shared-leaf-alternatives: Duplicating the native error struct across leaves would cause schema divergence and translation bugs.

#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <variant>

namespace computer_use_v2::detail::windows
{
    // Shared only because every independent OS leaf must preserve the same native
    // failure facts for the Public layer. It contains no workflow or fallback.
    struct NativeError
    {
        std::string operation;
        std::string type;
        std::string message;
        std::string api;
        std::string category;
        std::uint64_t code = 0;
    };

    template <typename T>
    struct NativeResult
    {
        std::optional<T> value;
        std::optional<NativeError> error;

        static NativeResult success(T value) { return {std::move(value), std::nullopt}; }
        static NativeResult failure(NativeError error) { return {std::nullopt, std::move(error)}; }
        explicit operator bool() const noexcept { return value.has_value() && !error.has_value(); }
    };

    using NativeOperationResult = NativeResult<std::monostate>;
}
