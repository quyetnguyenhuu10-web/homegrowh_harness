#pragma once
#include <message_hub/message_hub.h>
#include <nlohmann/json.hpp>
#include <condition_variable>
#include <deque>
#include <memory>
#include <map>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace sessions_v2_terminal {
class LiveStream final : public std::enable_shared_from_this<LiveStream> {
    struct Subscriber {
        std::mutex mutex;
        std::condition_variable available;
        std::deque<nlohmann::json> pending;
        bool obsolete = false, closing = false;
        std::string address;
    };
    struct Command {
        std::string tail;
        bool completed = false;
        std::shared_ptr<Subscriber> subscriber;
        // Completion-only subscribers receive a native command-finished signal,
        // never PTY output or synthetic timer/heartbeat events.
        std::vector<std::weak_ptr<Subscriber>> completion_waiters;
    };
    std::mutex mutex_;
    std::shared_ptr<Subscriber> active_;
    std::map<std::pair<std::string, std::uint64_t>, Command> commands_;
    std::vector<std::thread> workers_;
    // TerminalRun may start before Host's first stream subscription.
    // Keep the initial PTY frames in memory, never in the database.
    std::deque<nlohmann::json> waiting_;
public:
    void publish(const std::string& terminal_id, std::uint64_t command_id,
        std::string_view bytes, bool completed) noexcept;
    void subscribe(std::shared_ptr<message_hub::Client> sender, const std::string& stream_address);
    void subscribe_command(std::shared_ptr<message_hub::Client> sender,
        const std::string& terminal_id, std::uint64_t command_id,
        const std::string& stream_address);
    void subscribe_completion(std::shared_ptr<message_hub::Client> sender,
        const std::string& terminal_id, std::uint64_t command_id,
        const std::string& stream_address, std::uint32_t deadline_ms);
    void close() noexcept;
};
}
