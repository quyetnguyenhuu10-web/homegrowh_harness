#include "read_toml.h"

#include <toml++/toml.hpp>

#include <exception>
#include <system_error>

namespace mcp_client::detail
{
    namespace
    {
        Error failure(std::string operation, std::string type, std::string message,
            nlohmann::json::array_t data)
        {
            return {"mcp_client.toml", std::move(operation), std::move(type),
                std::move(message), std::move(data), {}};
        }

        nlohmann::json convert(const toml::node& node)
        {
            if (const auto* table = node.as_table())
            {
                auto value = nlohmann::json::object();
                for (const auto& [name, entry] : *table)
                    value[std::string(name.str())] = convert(entry);
                return value;
            }
            if (const auto* array = node.as_array())
            {
                auto value = nlohmann::json::array();
                for (const auto& entry : *array) value.push_back(convert(entry));
                return value;
            }
            if (const auto* value = node.as_string()) return value->get();
            if (const auto* value = node.as_integer()) return value->get();
            if (const auto* value = node.as_boolean()) return value->get();
            if (const auto* value = node.as_floating_point()) return value->get();
            throw std::invalid_argument("Unsupported TOML scalar type");
        }
    }

    Result<nlohmann::json> read_toml(const std::filesystem::path& path)
    {
        if (path.empty())
            return Result<nlohmann::json>::failure(failure(
                "read_toml", "validation_error", "TOML path is empty", {}));
        try
        {
            const auto document = toml::parse_file(path.string());
            return Result<nlohmann::json>::success(convert(document));
        }
        catch (const toml::parse_error& ex)
        {
            return Result<nlohmann::json>::failure(failure(
                "parse_file", "toml_parse_error", std::string(ex.description()),
                {{{"path", path.string()}, {"line", ex.source().begin.line},
                    {"column", ex.source().begin.column}}}));
        }
        catch (const std::system_error& ex)
        {
            return Result<nlohmann::json>::failure(failure(
                "parse_file", "system_error", ex.what(),
                {{{"path", path.string()}, {"category", ex.code().category().name()},
                    {"code", ex.code().value()}}}));
        }
        catch (const std::exception& ex)
        {
            return Result<nlohmann::json>::failure(failure(
                "read_toml", "validation_error", ex.what(),
                {{{"path", path.string()}}}));
        }
    }
}
