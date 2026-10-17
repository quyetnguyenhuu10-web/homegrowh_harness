#include "usage_calculation.h"

#include <fstream>
#include <iterator>
#include <limits>
#include <string>
#include <system_error>
#include <utility>

namespace model_protocol::context_usage
{
    namespace
    {
        using json = nlohmann::json;
        using MaybeTokens = detail::MaybeTokens;
        using TokensResult = detail::TokensResult;

        Error error(std::string_view operation, std::string_view type,
                    std::string_view message, json data = json::object())
        {
            return {
                "model_protocol", std::string(operation), std::string(type),
                std::string(message), json::array({std::move(data)}).get<json::array_t>(), {}
            };
        }

        template <typename T>
        Result<T> failure(std::string_view operation, std::string_view message, json data = json::object())
        {
            return Result<T>::failure(error(operation, "validation_error", message, std::move(data)));
        }

        TokensResult absent()
        {
            return TokensResult::success(MaybeTokens{});
        }

        TokensResult present(std::uint64_t value)
        {
            return TokensResult::success(MaybeTokens{value});
        }

        // 'null' means the path was not present; 0 is a real value.
        // Bad selector syntax is an error, not a missing field.
        Result<json> select(const json& source, const json& path)
        {
            if (!path.is_array() || path.empty())
                return failure<json>("select_usage", "Path must be a nonempty array", {{"path", path}});
            const json* current = &source;
            for (const auto& part : path)
            {
                if (part.is_string())
                {
                    if (!current->is_object())
                        return Result<json>::success(json(nullptr));
                    const auto item = current->find(part.get_ref<const std::string&>());
                    if (item == current->end())
                        return Result<json>::success(json(nullptr));
                    current = &*item;
                }
                else if (part.is_number_unsigned())
                {
                    if (!current->is_array())
                        return Result<json>::success(json(nullptr));
                    const auto index = part.get<std::size_t>();
                    if (index >= current->size())
                        return Result<json>::success(json(nullptr));
                    current = &(*current)[index];
                }
                else
                    return failure<json>("select_usage", "Path element must be a string or unsigned index",
                        {{"part", part}});
            }
            return Result<json>::success(json(*current));
        }

        TokensResult field(const json& usage, const json& paths, std::string_view name)
        {
            if (!paths.is_array() || paths.empty())
                return failure<MaybeTokens>("evaluate_usage", "Field paths must be a nonempty array",
                    {{"field", name}, {"paths", paths}});
            for (const auto& path : paths)
            {
                auto selected = select(usage, path);
                if (selected.error)
                    return TokensResult::failure(std::move(*selected.error));
                if (selected.value->is_null())
                    continue;
                if (!selected.value->is_number_unsigned()
                    && (!selected.value->is_number_integer()
                        || selected.value->get<std::int64_t>() < 0))
                    return failure<MaybeTokens>("evaluate_usage",
                        "Usage token count must be a nonnegative integer",
                        {{"field", name}, {"value", *selected.value}});
                return present(selected.value->get<std::uint64_t>());
            }
            return absent();
        }

        TokensResult run_operands(const json& operands, const json& fields,
                                  std::size_t depth, std::string_view op)
        {
            if (!operands.is_array() || operands.empty()
                || (op == "subtract" && operands.size() != 2))
                return failure<MaybeTokens>("evaluate_formula",
                    "Arithmetic operands must be a nonempty array (subtract requires two)",
                    {{"operation", op}, {"operands", operands}});
            std::uint64_t result = 0;
            bool initial = true;
            for (const auto& operand : operands)
            {
                auto child = detail::expression(operand, fields, depth + 1);
                if (child.error) return child;
                if (!*child.value) return absent();
                const auto number = **child.value;
                if (initial)
                {
                    result = number;
                    initial = false;
                }
                else if (op == "add")
                {
                    if (number > std::numeric_limits<std::uint64_t>::max() - result)
                        return failure<MaybeTokens>("evaluate_formula",
                            "Token arithmetic overflow", {{"operation", op}});
                    result += number;
                }
                else if (op == "subtract")
                {
                    if (number > result)
                        return failure<MaybeTokens>("evaluate_formula",
                            "Token arithmetic underflow", {{"operation", op}});
                    result -= number;
                }
            }
            return present(result);
        }
    }

    namespace detail
    {
        TokensResult expression(const json& node, const json& fields, std::size_t depth)
        {
            if (depth >= 32)
                return failure<MaybeTokens>("evaluate_formula", "Formula nesting limit exceeded");
            if (!node.is_object() || node.size() != 1)
                return failure<MaybeTokens>("evaluate_formula",
                    "Each expression must have exactly one operator", {{"expression", node}});
            const auto& key = node.begin().key();
            const auto& value = node.begin().value();
            if (key == "ref")
            {
                if (!value.is_string())
                    return failure<MaybeTokens>("evaluate_formula", "ref must be a string", {{"ref", value}});
                const auto name = value.get_ref<const std::string&>();
                if (!fields.contains(name))
                    return failure<MaybeTokens>("evaluate_formula",
                        "Unknown formula reference", {{"ref", name}});
                const auto& token = fields.at(name);
                if (token.is_null()) return absent();
                if (!token.is_number_unsigned()
                    && (!token.is_number_integer()
                        || token.get<std::int64_t>() < 0))
                    return failure<MaybeTokens>("evaluate_formula",
                        "Invalid formula source value", {{"ref", name}, {"value", token}});
                return present(token.get<std::uint64_t>());
            }
            if (key == "const")
            {
                if (!value.is_number_unsigned()
                    && (!value.is_number_integer()
                        || value.get<std::int64_t>() < 0))
                    return failure<MaybeTokens>("evaluate_formula",
                        "Token constant must be a nonnegative integer", {{"value", value}});
                return present(value.get<std::uint64_t>());
            }
            if (key == "add" || key == "subtract")
                return run_operands(value, fields, depth, key);
            if (key == "coalesce")
            {
                if (!value.is_array() || value.empty())
                    return failure<MaybeTokens>("evaluate_formula",
                        "coalesce requires at least one candidate", {{"value", value}});
                for (const auto& candidate : value)
                {
                    auto result = expression(candidate, fields, depth + 1);
                    if (result.error) return result;
                    if (*result.value) return result;
                }
                return absent();
            }
            return failure<MaybeTokens>("evaluate_formula",
                "Unknown formula operator", {{"operator", key}});
        }
    }

    namespace detail
    {
        Result<json> select_usage_path(const json& value, const json& path)
        {
            return select(value, path);
        }

        TokensResult resolve_usage_field(const json& usage, const json& paths, std::string_view name)
        {
            return field(usage, paths, name);
        }
    }
}
