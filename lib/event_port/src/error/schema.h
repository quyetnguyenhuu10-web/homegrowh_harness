#pragma once

#include <optional>
#include <string>
#include <utility>
#include <variant>
#include <vector>

#include <nlohmann/json.hpp>

namespace event_port
{
    struct Error
    {
        std::string source;
        std::string operation;
        std::string type;
        std::string message;
        nlohmann::json::array_t data;
        std::vector<Error> causes;
    };

    inline void to_json(nlohmann::json& json, const Error& error)
    {
        json = nlohmann::json{
            {"source", error.source},
            {"operation", error.operation},
            {"type", error.type},
            {"message", error.message},
            {"data", error.data},
            {"causes", error.causes}
        };
    }

    template <typename T>
    struct [[nodiscard]] Result
    {
        std::optional<T> value;
        std::optional<Error> error;

        static Result success(T&& value)
        {
            return Result(std::move(value), std::nullopt);
        }

        static Result failure(Error&& error)
        {
            return Result(std::nullopt, std::move(error));
        }

        explicit operator bool() const noexcept
        {
            return value.has_value() && !error.has_value();
        }

    private:
        Result(std::optional<T>&& value, std::optional<Error>&& error)
            : value(std::move(value)), error(std::move(error))
        {
        }
    };

    template <>
    struct [[nodiscard]] Result<void>
    {
        std::optional<std::monostate> value;
        std::optional<Error> error;

        static Result success()
        {
            return Result(std::monostate{}, std::nullopt);
        }

        static Result failure(Error&& error)
        {
            return Result(std::nullopt, std::move(error));
        }

        explicit operator bool() const noexcept
        {
            return value.has_value() && !error.has_value();
        }

    private:
        Result(std::optional<std::monostate>&& value, std::optional<Error>&& error)
            : value(std::move(value)), error(std::move(error))
        {
        }
    };
}
