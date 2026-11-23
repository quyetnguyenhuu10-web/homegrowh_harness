#pragma once
#include <message_hub/message_hub.h>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <nlohmann/json.hpp>

namespace tool_dispatcher_terminal
{
class DeltaForwarder final
{
    std::string address_;
    std::string conversation_id_;
    std::unique_ptr<message_hub::Client> connection_;
    mutable std::mutex mutex_;
    std::condition_variable wake_;
    std::deque<nlohmann::json> pending_;
    std::optional<std::string> failure_;
    bool closing_ = false;
    std::thread worker_;
    void run() noexcept;

  public:
    DeltaForwarder(std::string endpoint, std::string address, std::string conversation_id);
    DeltaForwarder(const DeltaForwarder&) = delete;
    DeltaForwarder& operator=(const DeltaForwarder&) = delete;
    ~DeltaForwarder();
    void publish(const std::string& terminal_id, std::string_view bytes, bool completed) noexcept;
    void check() const;
    void close();
};
} // namespace tool_dispatcher_terminal
