#pragma once
#include <ipc>
#include <nlohmann/json.hpp>
#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>

namespace sessions_v2_terminal
{
    // Ephemeral, bounded transport queue, NOT a screen/scrollback store.
    // While no client is subscribed, every PTY chunk is immediately discarded
    // from this channel; model TerminalRead owns its independent C++ buffer.
    class LiveStream final
    {
        struct Subscriber {
            std::mutex mutex;
            std::condition_variable available;
            std::deque<nlohmann::json> pending;
            std::size_t pending_bytes = 0;
            bool obsolete = false, overflow = false;
        };
        std::mutex mutex_;
        std::shared_ptr<Subscriber> active_;
    public:
        void publish(const std::string& terminal_id, std::string_view bytes) noexcept;
        void serve(ipc::connection connection, const std::string& owner_id);
        void close() noexcept;
    };
}
