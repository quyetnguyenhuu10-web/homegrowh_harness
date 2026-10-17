#include "read_json_file.h"
#include "path_text.shared_leaf.h"
#include "../error/error.shared_leaf.h"
#include <array>
#include <cerrno>
#include <fstream>

namespace tool_runtime::detail
{
    Result<nlohmann::json> read_json_file(
        const std::filesystem::path& path,
        std::string_view operation)
    {
        try
        {
            errno = 0;
            std::ifstream input(path, std::ios::binary);
            if (!input)
            {
                const int code = errno;
                auto details = nlohmann::json{{"path", path_text(path)}, {"rdstate", input.rdstate()}};
                return Result<nlohmann::json>::failure(code != 0
                    ? make_system_error(operation, "std::ifstream::open", {code, std::generic_category()}, std::move(details))
                    : make_error(operation, "io_error", "File stream failed to open", std::move(details)));
            }
            std::string text;
            std::array<char, 8192> buffer{};
            while (input)
            {
                errno = 0;
                input.read(buffer.data(), static_cast<std::streamsize>(buffer.size()));
                const int code = errno;
                text.append(buffer.data(), static_cast<std::size_t>(input.gcount()));
                if (input.bad() || (input.fail() && !input.eof()))
                {
                    auto details = nlohmann::json{{"path", path_text(path)}, {"rdstate", input.rdstate()}};
                    return Result<nlohmann::json>::failure(code != 0
                        ? make_system_error(operation, "std::ifstream::read", {code, std::generic_category()}, std::move(details))
                        : make_error(operation, "io_error", "File stream failed to read", std::move(details)));
                }
            }
            input.clear();
            errno = 0;
            input.close();
            if (input.fail())
            {
                const int code = errno;
                auto details = nlohmann::json{{"path", path_text(path)}, {"rdstate", input.rdstate()}};
                return Result<nlohmann::json>::failure(code != 0
                    ? make_system_error(operation, "std::ifstream::close", {code, std::generic_category()}, std::move(details))
                    : make_error(operation, "io_error", "File stream failed to close", std::move(details)));
            }
            return parse_json(text, operation, {{"path", path_text(path)}, {"api", "nlohmann::json::parse"}});
        }
        catch (const std::exception& exception)
        {
            return Result<nlohmann::json>::failure(exception_error(operation, exception, {{"path", path_text(path)}}));
        }
        catch (...)
        {
            return Result<nlohmann::json>::failure(current_exception_error(operation));
        }
    }
}
