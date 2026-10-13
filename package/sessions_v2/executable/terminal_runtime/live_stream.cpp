#include "live_stream.h"
#include <chrono>
#include <vector>

namespace sessions_v2_terminal
{
    namespace
    {
        constexpr std::size_t max_queued_bytes = 2 * 1024 * 1024;
        bool write(ipc::connection& connection, const nlohmann::json& value)
        {
            return !ipc::write(connection, nlohmann::json::to_cbor(value)).error.has_value();
        }
    }
    void LiveStream::publish(const std::string& terminal_id, std::string_view bytes) noexcept
    {
        try {
            std::shared_ptr<Subscriber> sub;
            { std::lock_guard lock(mutex_); sub = active_; }
            if (!sub || bytes.empty()) return;
            std::lock_guard lock(sub->mutex);
            if (sub->obsolete || sub->overflow) return;
            if (bytes.size() > max_queued_bytes || sub->pending_bytes + bytes.size() > max_queued_bytes) {
                // Never silently lose a byte and leave the VT parser in a
                // corrupted state. Require the client to reconnect fresh.
                sub->overflow = true;
            } else {
                const auto* first = reinterpret_cast<const std::uint8_t*>(bytes.data());
                std::vector<std::uint8_t> copy(first, first + bytes.size());
                sub->pending.push_back({{"kind", "output"}, {"terminalId", terminal_id},
                    {"bytes", nlohmann::json::binary(std::move(copy))}});
                sub->pending_bytes += bytes.size();
            }
            sub->available.notify_one();
        } catch (...) {
            // Output delivery must NEVER fail the model-owned ConPTY.
        }
    }
    void LiveStream::serve(ipc::connection connection, const std::string& owner_id)
    {
        auto received = ipc::read(connection);
        if (received.error || received.closed) return;
        try {
            const auto request = nlohmann::json::from_cbor(received.data);
            if (request.at("version") != 1 || request.at("operation") != "subscribe"
                || request.at("owner_id") != owner_id) return;
        } catch (...) { return; }
        auto sub = std::make_shared<Subscriber>();
        {
            std::lock_guard lock(mutex_);
            if (active_) {
                std::lock_guard previous(active_->mutex);
                active_->obsolete = true;
                active_->available.notify_one();
            }
            active_ = sub;
        }
        if (!write(connection, {{"kind", "connected"}})) return;
        for (;;) {
            nlohmann::json event;
            {
                std::unique_lock lock(sub->mutex);
                sub->available.wait_for(lock, std::chrono::seconds(1), [&] {
                    return sub->obsolete || sub->overflow || !sub->pending.empty();
                });
                if (sub->obsolete) break;
                if (sub->overflow) {
                    event = {{"kind", "overflow"}};
                    sub->obsolete = true;
                } else if (!sub->pending.empty()) {
                    event = std::move(sub->pending.front());
                    sub->pending.pop_front();
                    sub->pending_bytes -= event.at("bytes").get_binary().size();
                } else event = {{"kind", "heartbeat"}};
            }
            if (!write(connection, event)) break;
            if (event.at("kind") == "overflow") break;
        }
        std::lock_guard lock(mutex_);
        if (active_ == sub) active_.reset();
    }
    void LiveStream::close() noexcept
    {
        std::lock_guard lock(mutex_);
        if (!active_) return;
        std::lock_guard sub_lock(active_->mutex);
        active_->obsolete = true;
        active_->available.notify_one();
        active_.reset();
    }
}
