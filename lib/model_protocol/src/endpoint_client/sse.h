#pragma once

#include <model_protocol>

namespace model_protocol::endpoint_client
{
class SSE
{
  public:
    using EventHandler = Result<void> (*)(void*, std::string&&);

    Result<void> post(const std::string& url, std::string_view api_key, const nlohmann::json& body,
                      void* context, EventHandler on_event, std::stop_token stop = {},
                      const RequestHeaders& headers = {});
};
} // namespace model_protocol::endpoint_client
