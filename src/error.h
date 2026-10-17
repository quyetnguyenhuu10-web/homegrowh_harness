#pragma once

#include <account_sandbox>
#include <Windows.h>

#include <exception>
#include <string>
#include <string_view>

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
