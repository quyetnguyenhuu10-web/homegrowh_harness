#pragma once

#include <exception>
#include <condition_variable>
#include <mutex>
#include <optional>
#include <thread>
#include <unordered_set>

#include <event_port>
#include <event_port_capabilities.contract.h>
#include <message_hub/message_hub.h>

namespace sessions_v2_runtime
{
    class EventForwarder final
    {
    public:
        EventForwarder(message_hub::Client& connection, std::string address,
            std::string reply_address, sessions_v2::detail::EventPortCapabilities port);

        EventForwarder(const EventForwarder&) = delete;
        EventForwarder& operator=(const EventForwarder&) = delete;

        ~EventForwarder();

        void start();
        void stop() noexcept;
        // Called by the command-address reader when the Hub confirms that
        // the owning receiver has actually dequeued this event.
        void delivered(const std::string& message_id);
        void rethrow_if_failed() const;

    private:
        void run() noexcept;
        void set_error(std::exception_ptr error) noexcept;

        const sessions_v2::detail::EventPortCapabilities port_;
        message_hub::Client& connection_;
        std::string address_;
        std::string reply_address_;
        std::optional<event_port::Registration> registration_;
        std::thread thread_;

        mutable std::mutex error_mutex_;
        std::exception_ptr error_;
        std::mutex delivery_mutex_;
        std::condition_variable delivery_ready_;
        std::unordered_set<std::string> confirmed_;
        bool stopping_ = false;
        bool started_ = false;
    };
}
