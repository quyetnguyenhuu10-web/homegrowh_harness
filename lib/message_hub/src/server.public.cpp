#include <message_hub/message_hub.h>
#include "hub_state.shared_leaf.h"
#include "server.connection.support_public.h"
#include "server.delivery.support_public.h"
#if defined(_WIN32)
#include "windows/transport_listen.h"
#elif defined(__linux__)
#include "linux/transport_listen.h"
#endif
#if defined(_WIN32)
#include "windows/transport_accept.h"
#elif defined(__linux__)
#include "linux/transport_accept.h"
#endif
#if defined(_WIN32)
#include "windows/transport_interrupt.h"
#elif defined(__linux__)
#include "linux/transport_interrupt.h"
#endif
#include <thread>
#include <iostream>

namespace message_hub
{
struct Server::Impl
{
    explicit Impl(Config config) : state(std::move(config)) {}
    detail::HubState state;
    std::shared_ptr<detail::Listener> listener;
    std::thread accept_thread;
    std::vector<std::thread> readers;
    std::vector<std::shared_ptr<detail::Transport>> connections;
};

Server::Server(Config options) : impl_(std::make_unique<Impl>(std::move(options))) {}
Server::~Server() { stop(); }

Status Server::start()
{
    auto& s = impl_->state;
    if (s.running)
        return Status::failure(detail::failure("start", "invalid_state", "Server already started"));
    if (s.config.workers == 0 || s.config.workers > 256 || s.config.max_queued_per_address == 0 ||
        s.config.max_inflight_per_worker == 0 || s.config.ack_timeout.count() <= 0)
        return Status::failure(
            detail::failure("start", "invalid_argument", "Invalid worker/buffer/ACK limits"));
#if defined(_WIN32)
    auto listener = ::message_hub::detail::windows::transport_listen(s.config.endpoint);
#elif defined(__linux__)
    auto listener = ::message_hub::detail::linux_transport::transport_listen(s.config.endpoint);
#endif
    if (!listener.ok())
        return Status::failure(std::move(*listener.error));
    impl_->listener = std::move(*listener.value);
    s.running = true;
    try
    {
        for (std::size_t i = 0; i < s.config.workers; ++i)
            s.workers.push_back(std::make_unique<detail::WorkerSlot>());
        for (std::size_t i = 0; i < s.config.workers; ++i)
            s.workers[i]->thread = std::thread([&, i] { detail::deliver_worker(s, i); });
        impl_->accept_thread = std::thread(
            [this]
            {
                auto& state = impl_->state;
                while (state.running)
                {
#if defined(_WIN32)
                    auto accepted = ::message_hub::detail::windows::transport_accept(*impl_->listener);
#elif defined(__linux__)
                    auto accepted = ::message_hub::detail::linux_transport::transport_accept(*impl_->listener);
#endif
                    if (!accepted.ok())
                    {
                        if (state.running)
                            std::cerr << accepted.error->message << std::endl;
                        break;
                    }
                    if (!state.running)
                        break;
                    auto connection = std::move(*accepted.value);
                    impl_->connections.push_back(connection); // accept-thread only
                    impl_->readers.emplace_back([&state, connection]
                                                { detail::serve_connection(state, connection); });
                }
            });
    }
    catch (const std::exception& e)
    {
        auto error = detail::failure("start", "system_error", e.what());
        stop();
        return Status::failure(std::move(error));
    }
    return Status::success(true);
}

void Server::stop() noexcept
{
    if (!impl_ || !impl_->state.running.exchange(false))
        return;
    auto& s = impl_->state;
    for (auto& worker : s.workers)
        worker->ready_cv.notify_all();
    if (impl_->accept_thread.joinable())
    {
        if (impl_->listener)
        {
            auto interrupted =
#if defined(_WIN32)
                ::message_hub::detail::windows::transport_interrupt(impl_->accept_thread, impl_->listener->native.load());
#elif defined(__linux__)
                ::message_hub::detail::linux_transport::transport_interrupt(impl_->accept_thread, impl_->listener->native.load());
#endif
            if (!interrupted.ok())
                std::cerr << interrupted.error->message << std::endl;
        }
        impl_->accept_thread.join();
    }
    for (auto& connection : impl_->connections)
    {
        connection->stopped = true;
        // Cancel outstanding reads AND writes on the endpoint before joining
        // readers or delivery workers. Closing with a peer still blocked in
        // receive must not keep the server alive indefinitely.
#if defined(_WIN32)
        auto interrupted = ::message_hub::detail::windows::transport_interrupt(impl_->accept_thread, connection->native);
#elif defined(__linux__)
        auto interrupted = ::message_hub::detail::linux_transport::transport_interrupt(impl_->accept_thread, connection->native);
#endif
        if (!interrupted.ok())
            std::cerr << interrupted.error->message << std::endl;
    }
    for (auto& reader : impl_->readers)
    {
        // Each reader belongs to its corresponding accepted connection.
        if (reader.joinable())
        {
            const auto index = static_cast<std::size_t>(&reader - impl_->readers.data());
            if (index < impl_->connections.size())
            {
#if defined(_WIN32)
                auto interrupted = ::message_hub::detail::windows::transport_interrupt(reader, impl_->connections[index]->native);
#elif defined(__linux__)
                auto interrupted = ::message_hub::detail::linux_transport::transport_interrupt(reader, impl_->connections[index]->native);
#endif
                if (!interrupted.ok())
                    std::cerr << interrupted.error->message << std::endl;
            }
        }
        if (reader.joinable())
            reader.join();
    }
    for (auto& worker : s.workers)
        if (worker->thread.joinable())
            worker->thread.join();
    impl_->readers.clear();
    impl_->connections.clear();
    s.workers.clear();
    {
        std::lock_guard guard(s.mutex);
        s.addresses.clear();
        s.inflight.clear();
    }
    impl_->listener.reset();
}
} // namespace message_hub
