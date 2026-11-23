#include "live_stream.h"
#include <algorithm>
#include <chrono>
#include <thread>

namespace tool_dispatcher_terminal
{
namespace
{
// Transport packet size only; no limit is imposed on total command output.
constexpr std::size_t wire_chunk_bytes = 8 * 1024 * 1024;
bool send(message_hub::Client& client, const std::string& address, const nlohmann::json& event)
{
    const auto packet = nlohmann::json::to_cbor(event);
    return client.send(address, packet).ok();
}
} // namespace
void LiveStream::publish(const std::string& terminal_id, std::string_view bytes, bool completed) noexcept
{
    try
    {
        if (bytes.empty() && !completed)
            return;
        std::vector<nlohmann::json> frames;
        for (std::size_t position = 0; position < bytes.size();)
        {
            const auto count = std::min(wire_chunk_bytes, bytes.size() - position);
            const auto* begin = reinterpret_cast<const std::uint8_t*>(bytes.data() + position);
            const bool final = completed && position + count == bytes.size();
            frames.push_back(
                {{"kind", final ? "completed" : "output"},
                 {"terminalId", terminal_id},
                 {"bytes", nlohmann::json::binary(std::vector<std::uint8_t>(begin, begin + count))}});
            position += count;
        }
        if (frames.empty())
            frames.push_back({{"kind", "completed"},
                              {"terminalId", terminal_id},
                              {"bytes", nlohmann::json::binary(std::vector<std::uint8_t>{})}});
        {
            std::lock_guard owner(mutex_);
            auto& command = commands_[terminal_id];
            command.tail.append(bytes);
            if (completed)
                command.completed = true;
            if (completed)
            {
                for (auto iterator = command.completion_waiters.begin();
                     iterator != command.completion_waiters.end();)
                {
                    if (auto sub = iterator->lock())
                    {
                        std::lock_guard receiver(sub->mutex);
                        if (!sub->obsolete && !sub->closing)
                        {
                            sub->pending.push_back({{"kind", "completed"}, {"terminalId", terminal_id}});
                            sub->available.notify_one();
                        }
                        ++iterator;
                    }
                    else
                        iterator = command.completion_waiters.erase(iterator);
                }
            }
            if (command.subscriber)
            {
                const auto& sub = command.subscriber;
                std::lock_guard receiver(sub->mutex);
                if (!sub->obsolete)
                {
                    for (const auto& frame : frames)
                        sub->pending.push_back(frame);
                    sub->available.notify_one();
                }
            }
            if (!active_)
            {
                for (auto& frame : frames)
                    waiting_.push_back(std::move(frame));
                return;
            }
            const auto& sub = active_;
            std::lock_guard receiver(sub->mutex);
            if (sub->obsolete)
                return;
            for (auto& frame : frames)
                sub->pending.push_back(std::move(frame));
            sub->available.notify_one();
        }
    }
    catch (...)
    { /* Display failure must never stop ConPTY. */
    }
}
void LiveStream::subscribe_command(std::shared_ptr<message_hub::Client> sender,
                                   const std::string& terminal_id, const std::string& address)
{
    auto sub = std::make_shared<Subscriber>();
    sub->address = address;
    std::string snapshot;
    bool initial_completed = false;
    {
        // Snapshot and subscriber registration are one atomic handoff:
        // neither early output nor a completion can slip between them.
        std::lock_guard lock(mutex_);
        auto& command = commands_[terminal_id];
        if (command.subscriber)
        {
            std::lock_guard previous(command.subscriber->mutex);
            command.subscriber->obsolete = true;
            command.subscriber->available.notify_one();
        }
        snapshot = command.tail;
        initial_completed = command.completed;
        command.subscriber = sub;
    }
    auto owner = shared_from_this();
    std::lock_guard thread_lock(mutex_);
    workers_.emplace_back(
        [owner, sub, sender = std::move(sender), snapshot = std::move(snapshot), initial_completed,
         terminal_id]
        {
            if (!send(*sender, sub->address, {{"kind", "connected"}}))
                return;
            const auto first_count = std::min(wire_chunk_bytes, snapshot.size());
            const auto* first = reinterpret_cast<const std::uint8_t*>(snapshot.data());
            if (!send(*sender, sub->address,
                      {{"kind", "snapshot"},
                       {"terminalId", terminal_id},
                       {"completed", initial_completed && first_count == snapshot.size()},
                       {"bytes",
                        nlohmann::json::binary(std::vector<std::uint8_t>(first, first + first_count))}}))
                return;
            for (std::size_t position = first_count; position < snapshot.size();)
            {
                const auto count = std::min(wire_chunk_bytes, snapshot.size() - position);
                const auto* begin = first + position;
                if (!send(
                        *sender, sub->address,
                        {{"kind", "output"},
                         {"terminalId", terminal_id},
                         {"bytes", nlohmann::json::binary(std::vector<std::uint8_t>(begin, begin + count))}}))
                    return;
                position += count;
            }
            if (initial_completed)
            {
                if (first_count != snapshot.size())
                    (void)send(*sender, sub->address,
                               {{"kind", "completed"},
                                {"terminalId", terminal_id},
                                {"bytes", nlohmann::json::binary(std::vector<std::uint8_t>{})}});
                return;
            }
            for (;;)
            {
                nlohmann::json event;
                {
                    std::unique_lock lock(sub->mutex);
                    sub->available.wait_for(
                        lock, std::chrono::seconds(1),
                        [&] { return sub->obsolete || sub->closing || !sub->pending.empty(); });
                    if (sub->obsolete)
                        break;
                    if (sub->closing && sub->pending.empty())
                        break;
                    if (!sub->pending.empty())
                    {
                        event = std::move(sub->pending.front());
                        sub->pending.pop_front();
                    }
                    else
                        event = {{"kind", "heartbeat"}};
                }
                if (!send(*sender, sub->address, event) || event.at("kind") == "completed")
                    break;
            }
            std::lock_guard lock(owner->mutex_);
            const auto found = owner->commands_.find(terminal_id);
            if (found != owner->commands_.end() && found->second.subscriber == sub)
                found->second.subscriber.reset();
        });
}
void LiveStream::subscribe(std::shared_ptr<message_hub::Client> sender, const std::string& address)
{
    auto sub = std::make_shared<Subscriber>();
    sub->address = address;
    {
        std::lock_guard lock(mutex_);
        if (active_)
        {
            std::lock_guard previous(active_->mutex);
            active_->obsolete = true;
            active_->available.notify_one();
        }
        {
            std::lock_guard receiver(sub->mutex);
            sub->pending.swap(waiting_);
        }
        active_ = sub;
    }
    auto owner = shared_from_this();
    std::lock_guard thread_lock(mutex_);
    workers_.emplace_back(
        [owner, sub, sender = std::move(sender)]
        {
            if (!send(*sender, sub->address, {{"kind", "connected"}}))
            {
                std::lock_guard lock(owner->mutex_);
                if (owner->active_ == sub)
                    owner->active_.reset();
                return;
            }
            for (;;)
            {
                nlohmann::json event;
                {
                    std::unique_lock lock(sub->mutex);
                    sub->available.wait_for(
                        lock, std::chrono::seconds(1),
                        [&] { return sub->obsolete || sub->closing || !sub->pending.empty(); });
                    if (sub->obsolete)
                        break;
                    if (sub->closing && sub->pending.empty())
                        break;
                    if (!sub->pending.empty())
                    {
                        event = std::move(sub->pending.front());
                        sub->pending.pop_front();
                    }
                    else
                        event = {{"kind", "heartbeat"}};
                }
                if (!send(*sender, sub->address, event))
                    break;
            }
            std::lock_guard lock(owner->mutex_);
            if (owner->active_ == sub)
                owner->active_.reset();
        });
}
void LiveStream::subscribe_completion(std::shared_ptr<message_hub::Client> sender,
                                      const std::string& terminal_id, const std::string& address,
                                      std::uint32_t deadline_ms)
{
    auto sub = std::make_shared<Subscriber>();
    sub->address = address;
    bool completed = false;
    {
        // Native completion state and subscription are one atomic handoff;
        // even a command that exited before this call cannot lose its signal.
        std::lock_guard lock(mutex_);
        auto& command = commands_[terminal_id];
        completed = command.completed;
        if (!completed)
            command.completion_waiters.emplace_back(sub);
    }
    auto owner = shared_from_this();
    std::lock_guard thread_lock(mutex_);
    workers_.emplace_back(
        [owner, sub, sender = std::move(sender), completed, deadline_ms, terminal_id]
        {
            nlohmann::json event;
            if (completed)
            {
                event = {{"kind", "completed"}, {"terminalId", terminal_id}};
            }
            else
            {
                std::unique_lock lock(sub->mutex);
                sub->available.wait_for(lock, std::chrono::milliseconds(deadline_ms), [&]
                                        { return sub->obsolete || sub->closing || !sub->pending.empty(); });
                if (sub->obsolete || sub->pending.empty())
                    return;
                event = std::move(sub->pending.front());
                sub->pending.pop_front();
            }
            (void)send(*sender, sub->address, event);
        });
}
void LiveStream::close() noexcept
{
    std::vector<std::thread> workers;
    // Keep subscriber objects alive after releasing their mutex. Resetting
    // the last shared_ptr inside its own lock destroyed a BUSY std::mutex.
    std::vector<std::shared_ptr<Subscriber>> closing;
    {
        std::lock_guard lock(mutex_);
        waiting_.clear();
        for (auto& [id, command] : commands_)
        {
            for (auto& listener : command.completion_waiters)
            {
                if (auto sub = listener.lock())
                {
                    closing.push_back(sub);
                    std::lock_guard sub_lock(sub->mutex);
                    sub->closing = true;
                    sub->available.notify_one();
                }
            }
            command.completion_waiters.clear();
            if (!command.subscriber)
                continue;
            auto sub = command.subscriber;
            closing.push_back(sub);
            {
                std::lock_guard sub_lock(sub->mutex);
                // Drain every completed PTY frame to its command address
                // before the daemon releases its Hub server. "obsolete"
                // is reserved for replaced subscribers, not owner shutdown.
                sub->closing = true;
                sub->available.notify_one();
            }
            command.subscriber.reset();
        }
        commands_.clear();
        if (active_)
        {
            auto sub = active_;
            closing.push_back(sub);
            {
                std::lock_guard sub_lock(sub->mutex);
                sub->closing = true;
                sub->available.notify_one();
            }
            active_.reset();
        }
        workers.swap(workers_);
    }
    for (auto& worker : workers)
        if (worker.joinable())
            worker.join();
}
} // namespace tool_dispatcher_terminal
