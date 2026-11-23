#pragma once

#include <event_port_capabilities.contract.h>
#include <cstdint>
#include <stop_token>
#include <string>

namespace sessions_v2::detail
{
struct HandledToolCall;
struct RuntimeRequirements;

class RemoteToolExecutor final
{
  public:
    RemoteToolExecutor(EventPortCapabilities port, const RuntimeRequirements& runtime,
                       std::stop_token cancelled, std::string lane);
    HandledToolCall execute(const nlohmann::json& call,
                            std::uint64_t turn_id = 0, std::uint64_t tool_index = 0);
    void finish_worker();

  private:
    nlohmann::json exchange(nlohmann::json request);
    EventPortCapabilities port_;
    const RuntimeRequirements& runtime_;
    std::stop_token cancelled_;
    std::string lane_;
};
} // namespace sessions_v2::detail
