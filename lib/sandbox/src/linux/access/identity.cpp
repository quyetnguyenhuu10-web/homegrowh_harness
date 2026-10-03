#include "identity.h"
#include "../../error/error_schema.h"

#include <cstdint>
#include <iomanip>
#include <sstream>
#include <string>

namespace sandbox::detail::filesystem::linux
{
    namespace
    {
        std::uint64_t fnv1a_64(std::string_view input)
        {
            std::uint64_t value = 14695981039346656037ull;
            for (const unsigned char byte : input)
            {
                value ^= byte;
                value *= 1099511628211ull;
            }
            return value;
        }

        std::wstring hex64(std::uint64_t value)
        {
            std::wostringstream stream;
            stream << std::uppercase
                   << std::hex
                   << std::setw(16)
                   << std::setfill(L'0')
                   << value;
            return stream.str();
        }
    }

    Result<std::filesystem::path> canonical_existing_path(
        const std::filesystem::path& input)
    {
        if (input.empty())
        {
            return Result<std::filesystem::path>::failure(
                sandbox::detail::make_error(
                    "canonical_existing_path",
                    "invalid_argument",
                    "sandbox registry path must not be empty"));
        }

        std::error_code error;
        auto canonical = std::filesystem::canonical(input, error);
        if (error)
        {
            return Result<std::filesystem::path>::failure(
                sandbox::detail::make_system_error(
                    "std::filesystem::canonical",
                    error,
                    input));
        }
        canonical = canonical.lexically_normal();
        return Result<std::filesystem::path>::success(std::move(canonical));
    }

    Result<std::string_view> permission_name(filesystem_access value)
    {
        std::string_view name;
        switch (value)
        {
        case filesystem_access::read_only:
            name = "read_only";
            break;
        case filesystem_access::read_write:
            name = "read_write";
            break;
        default:
            return Result<std::string_view>::failure(
                sandbox::detail::make_error(
                    "permission_name",
                    "invalid_argument",
                    "unknown sandbox permission"));
        }
        return Result<std::string_view>::success(std::move(name));
    }

    Result<std::wstring> policy_identity(
        const std::filesystem::path& canonical_path,
        filesystem_access access)
    {
        auto access_name = permission_name(access);
        if (access_name.error)
            return Result<std::wstring>::failure(std::move(*access_name.error));

        std::string material(capability_signature);
        material.push_back('\n');
        material += canonical_path.native();
        material.push_back('\n');
        material += access == filesystem_access::read_write
            ? "read_modify"
            : std::string(*access_name.value);

        std::wstring identity = L"HomegrowphHarnessFilesystem"
            + hex64(fnv1a_64(material));
        return Result<std::wstring>::success(std::move(identity));
    }
}