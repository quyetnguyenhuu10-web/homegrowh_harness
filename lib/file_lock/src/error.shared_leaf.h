#pragma once

#include <file_lock>
#include <exception>
#include <string>
#include <string_view>

namespace file_lock::detail
{
    // Shared error conversion boundary: native leaves must preserve exact OS
    // code, API, category and path while returning the same six-field Error.
    Error error(std::string_view operation, std::string_view type,
        std::string message, nlohmann::json context = nullptr);
    Error system_error(std::string_view operation, const char* api,
        int code, std::string message, const std::string& path, const char* category);
    Error exception_error(std::string_view operation, const std::exception& ex);
}
