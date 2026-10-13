#pragma once

#include <model_protocol>

#include <exception>
#include <string_view>

namespace model_protocol::endpoint_client::error_detail
{
    Error make_error(
        std::string_view operation,
        std::string_view type,
        std::string_view message,
        nlohmann::json::array_t data = {});

    Error capture_exception(
        std::exception_ptr exception,
        std::string_view operation,
        nlohmann::json::array_t data = {});
}
