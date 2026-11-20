#pragma once

// Public executable-wide six-field failure contract. Every native entrypoint
// uses the same sandbox Error, OS code and original causal chain. Validation,
// formatting and translation are shared inline to every native entrypoint and test.
#include <account_sandbox>
#include <Windows.h>

#include <exception>
#include <filesystem>
#include <iostream>
#include <string>
#include <string_view>
#include <system_error>
#include <typeinfo>

namespace homegrowth
{
    // The executable and every module use the same six-field Error/HHError
    // contract. The sandbox's public Error is reused, not redefined.
    using HHError = account_sandbox::Error;

    [[nodiscard]] HHError capture_error(const std::exception& exception,
        std::string_view operation);
    [[nodiscard]] HHError unknown_error(std::string_view operation);
    [[nodiscard]] HHError win32_error(std::string_view operation, DWORD code);
    [[noreturn]] void invalid_argument(std::string_view operation, std::string message);
    int report_error(const HHError& error, int exit_code = 1);
}

// Executable-wide native errors have one authored, header-only owner.
namespace homegrowth
{
    namespace detail
    {
        inline constexpr std::string_view source = "homegrowth_harness";

        inline std::string path_string(const std::filesystem::path& path)
        {
            const auto utf8 = path.u8string();
            return {utf8.begin(), utf8.end()};
        }
    }

    inline HHError capture_error(const std::exception& exception, std::string_view operation)
    {
        // Never reconstruct an already-normalized native/library Error.
        if (const auto* owned =
            dynamic_cast<const account_sandbox::ErrorException*>(&exception))
            return owned->error();

        if (const auto* filesystem =
            dynamic_cast<const std::filesystem::filesystem_error*>(&exception))
            return {std::string(detail::source), std::string(operation), "system_error",
                exception.what(),
                {{{"code", filesystem->code().value()},
                  {"category", filesystem->code().category().name()},
                  {"path", detail::path_string(filesystem->path1())},
                  {"path2", detail::path_string(filesystem->path2())}}}, {}};

        if (const auto* system = dynamic_cast<const std::system_error*>(&exception))
            return {std::string(detail::source), std::string(operation), "system_error",
                exception.what(),
                {{{"code", system->code().value()},
                  {"category", system->code().category().name()}}}, {}};

        return {std::string(detail::source), std::string(operation), "exception",
            exception.what(), {{{"exception_type", typeid(exception).name()}}}, {}};
    }

    inline HHError win32_error(std::string_view operation, DWORD code)
    {
        return {std::string(detail::source), std::string(operation), "system_error",
            std::string(operation),
            {{{"api", std::string(operation)}, {"code", code}, {"category", "win32"}}}, {}};
    }

    inline HHError unknown_error(std::string_view operation)
    {
        return {std::string(detail::source), std::string(operation), "exception",
            "Unknown exception", {}, {}};
    }

    inline void invalid_argument(std::string_view operation, std::string message)
    {
        throw account_sandbox::ErrorException(
            HHError{std::string(detail::source), std::string(operation), "invalid_argument",
                std::move(message), {}, {}});
    }

    inline int report_error(const HHError& error, int exit_code)
    {
        std::cerr << nlohmann::json(error).dump(2) << '\n';
        return exit_code;
    }
}
