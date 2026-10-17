#include "error.h"

#include <filesystem>
#include <iostream>
#include <system_error>
#include <typeinfo>

namespace homegrowth
{
    namespace
    {
        constexpr std::string_view source = "homegrowth_harness";

        std::string path_string(const std::filesystem::path& path)
        {
            const auto utf8 = path.u8string();
            return {utf8.begin(), utf8.end()};
        }
    }

    HHError capture_error(const std::exception& exception, std::string_view operation)
    {
        // Never reconstruct an already-normalized native/library Error.
        if (const auto* owned =
            dynamic_cast<const account_sandbox::ErrorException*>(&exception))
            return owned->error();

        if (const auto* filesystem =
            dynamic_cast<const std::filesystem::filesystem_error*>(&exception))
            return {std::string(source), std::string(operation), "system_error",
                exception.what(),
                {{{"code", filesystem->code().value()},
                  {"category", filesystem->code().category().name()},
                  {"path", path_string(filesystem->path1())},
                  {"path2", path_string(filesystem->path2())}}}, {}};

        if (const auto* system = dynamic_cast<const std::system_error*>(&exception))
            return {std::string(source), std::string(operation), "system_error",
                exception.what(),
                {{{"code", system->code().value()},
                  {"category", system->code().category().name()}}}, {}};

        return {std::string(source), std::string(operation), "exception",
            exception.what(), {{{"exception_type", typeid(exception).name()}}}, {}};
    }

    HHError win32_error(std::string_view operation, DWORD code)
    {
        return {std::string(source), std::string(operation), "system_error",
            std::string(operation),
            {{{"api", std::string(operation)}, {"code", code}, {"category", "win32"}}}, {}};
    }

    HHError unknown_error(std::string_view operation)
    {
        return {std::string(source), std::string(operation), "exception",
            "Unknown exception", {}, {}};
    }

    void invalid_argument(std::string_view operation, std::string message)
    {
        throw account_sandbox::ErrorException(
            HHError{std::string(source), std::string(operation), "invalid_argument",
                std::move(message), {}, {}});
    }

    int report_error(const HHError& error, int exit_code)
    {
        std::cerr << nlohmann::json(error).dump(2) << '\n';
        return exit_code;
    }
}
