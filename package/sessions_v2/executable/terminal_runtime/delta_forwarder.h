#pragma once
#include <message_hub/message_hub.h>
#include <condition_variable>
#include <chrono>
#include <cstdint>
#include <deque>
#include <exception>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <nlohmann/json.hpp>

namespace sessions_v2_terminal
{
class DeltaForwarder final
{
  public:
    using CompletionTimes = std::optional<std::pair<std::int64_t, std::int64_t>>;
    struct Stats
    {
        std::size_t pending_bytes = 0;
        std::size_t pending_frames = 0;
        std::size_t peak_bytes = 0;
        std::uint64_t retries = 0;
        std::uint64_t coalesced = 0;
        std::uint64_t recoveries = 0;
        bool congested = false;
    };

  private:
    struct Frame
    {
        std::string terminal_id;
        std::string bytes;
        bool completed;
        CompletionTimes completion_times;
    };
    std::string address_;
    std::string conversation_id_;
    std::unique_ptr<message_hub::Client> connection_;
    std::string receipt_address_;
    std::string receipt_handle_;
    mutable std::mutex mutex_;
    std::condition_variable wake_;
    std::deque<Frame> pending_;
    Stats stats_;
    std::exception_ptr failure_;
    std::optional<std::chrono::steady_clock::time_point> closing_deadline_;
    bool closing_ = false;
    std::thread worker_;
    void enqueue(Frame frame);
    void fail(std::exception_ptr error) noexcept;
    void run() noexcept;

  public:
    DeltaForwarder(std::string endpoint, std::string address, std::string conversation_id);
    DeltaForwarder(const DeltaForwarder&) = delete;
    DeltaForwarder& operator=(const DeltaForwarder&) = delete;
    ~DeltaForwarder();
    void publish(const std::string& terminal_id, std::string_view bytes, bool completed,
                 CompletionTimes completion_times = {});
    Stats stats() const;
    void check() const;
    void close();
};
} // namespace sessions_v2_terminal
