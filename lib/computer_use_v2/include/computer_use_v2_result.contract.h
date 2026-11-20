#pragma once

#include <optional>
#include <string>
#include <utility>
#include <variant>
#include <vector>

#include <nlohmann/json.hpp>

namespace computer_use_v2
{
// Independent public value contract shared by the resident-session guard
// and the individual computer-use Public operations.
struct Error
{
    std::string source;
    std::string operation;
    std::string type;
    std::string message;
    nlohmann::json::array_t data;
    std::vector<Error> causes;
};

template <typename T> struct [[nodiscard]] Result
{
    std::optional<T> value;
    std::optional<Error> error;

    static Result success(T value) { return {std::move(value), std::nullopt}; }
    static Result failure(Error error) { return {std::nullopt, std::move(error)}; }
    explicit operator bool() const noexcept { return value.has_value() && !error.has_value(); }
};

using OperationResult = Result<std::monostate>;
} // namespace computer_use_v2
