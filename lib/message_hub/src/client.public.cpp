#include <message_hub/message_hub.h>
#include "client_state.shared_leaf.h"
#include "client.command.support_public.h"
#include "client.reader.support_public.h"
#if defined(_WIN32)
#include "windows/transport_connect.h"
#elif defined(__linux__)
#include "linux/transport_connect.h"
#endif
#if defined(_WIN32)
#include "windows/transport_write.h"
#elif defined(__linux__)
#include "linux/transport_write.h"
#endif
#if defined(_WIN32)
#include "windows/transport_interrupt.h"
#elif defined(__linux__)
#include "linux/transport_interrupt.h"
#endif
#include "error.shared_leaf.h"
#include <thread>

namespace message_hub
{
struct Client::Impl
{
    detail::ClientState state;
    std::thread reader;
};
Client::Client(std::unique_ptr<Impl> impl) : impl_(std::move(impl)) {}
Client::~Client() { close(); }

Result<std::unique_ptr<Client>> Client::connect(const std::string& endpoint)
{
#if defined(_WIN32)
    auto connected = ::message_hub::detail::windows::transport_connect(endpoint);
#elif defined(__linux__)
    auto connected = ::message_hub::detail::linux_transport::transport_connect(endpoint);
#endif
    if (!connected.ok())
        return Result<std::unique_ptr<Client>>::failure(*connected.error);
    auto impl = std::make_unique<Impl>();
    impl->state.transport = std::move(*connected.value);
    try
    {
        impl->reader = std::thread([&state = impl->state] { detail::client_read_loop(state); });
    }
    catch (const std::exception& e)
    {
        return Result<std::unique_ptr<Client>>::failure(detail::failure("connect", "system_error", e.what()));
    }
    return Result<std::unique_ptr<Client>>::success(std::unique_ptr<Client>(new Client(std::move(impl))));
}

Result<std::string> Client::register_address(const std::string& address)
{
    detail::Frame frame;
    frame.operation = detail::Operation::register_address;
    frame.address = address;
    auto result = detail::client_command(impl_->state, std::move(frame));
    if (!result.ok())
        return Result<std::string>::failure(*result.error);
    try
    {
        auto handle = result.value->handle;
        std::lock_guard guard(impl_->state.mutex);
        impl_->state.handles[handle] = address;
        return Result<std::string>::success(std::move(handle));
    }
    catch (const std::exception& e)
    {
        return Result<std::string>::failure(detail::failure("register", "protocol_error", e.what()));
    }
}

Result<std::string> Client::send(const std::string& address, std::span<const std::uint8_t> payload,
                                 std::optional<std::string> reply_address)
{
    detail::Frame frame;
    frame.operation = detail::Operation::send;
    frame.address = address;
    frame.payload.assign(payload.begin(), payload.end());
    if (reply_address)
        frame.reply_address = *reply_address;
    auto result = detail::client_command(impl_->state, std::move(frame));
    if (!result.ok())
        return Result<std::string>::failure(*result.error);
    try
    {
        return Result<std::string>::success(result.value->message_id);
    }
    catch (const std::exception& e)
    {
        return Result<std::string>::failure(detail::failure("send", "protocol_error", e.what()));
    }
}

Result<Message> Client::receive(const std::string& handle, std::int64_t timeout_ms)
{
    if (timeout_ms < -1)
        return Result<Message>::failure(detail::failure("receive", "invalid_argument", "Invalid timeout"));
    // Only one caller can dequeue/send ACK at once: no duplicate delivery.
    std::lock_guard receiver(impl_->state.receive_mutex);
    std::unique_lock guard(impl_->state.mutex);
    auto owned = impl_->state.handles.find(handle);
    if (owned == impl_->state.handles.end())
        return Result<Message>::failure(detail::failure("receive", "permission_denied", "Unknown handle"));
    const std::string address = owned->second;
    auto ready = [&]
    {
        return !impl_->state.inbox[address].empty() || !impl_->state.running ||
               !impl_->state.handles.contains(handle);
    };
    if (timeout_ms == -1)
        impl_->state.ready.wait(guard, ready);
    else if (!impl_->state.ready.wait_for(guard, std::chrono::milliseconds(timeout_ms), ready))
        return Result<Message>::failure(
            detail::failure("receive", "timeout", "Timed out waiting for message"));
    if (!impl_->state.handles.contains(handle))
        return Result<Message>::failure(detail::failure("receive", "closed", "Address unregistered"));
    if (impl_->state.inbox[address].empty())
    {
        if (impl_->state.read_error)
            return Result<Message>::failure(*impl_->state.read_error);
        return Result<Message>::failure(detail::failure("receive", "closed", "Connection closed"));
    }
    auto message = impl_->state.inbox[address].front();
    guard.unlock();
    if (message.kind == MessageKind::data)
    {
        detail::Frame ack_frame;
        ack_frame.operation = detail::Operation::ack;
        ack_frame.address = "ipc.control";
        ack_frame.message_id = message.message_id;
#if defined(_WIN32)
        auto ack = ::message_hub::detail::windows::transport_write(*impl_->state.transport, ack_frame);
#elif defined(__linux__)
        auto ack = ::message_hub::detail::linux_transport::transport_write(*impl_->state.transport, ack_frame);
#endif
        if (!ack.ok())
            return Result<Message>::failure(*ack.error);
    }
    guard.lock();
    auto& queue = impl_->state.inbox[address];
    if (!queue.empty() && queue.front().message_id == message.message_id &&
        queue.front().kind == message.kind)
        queue.pop_front();
    return Result<Message>::success(std::move(message));
}

Status Client::unregister(const std::string& handle)
{
    {
        std::lock_guard guard(impl_->state.mutex);
        if (!impl_->state.handles.contains(handle))
            return Status::failure(detail::failure("unregister", "permission_denied", "Unknown handle"));
    }
    detail::Frame frame;
    frame.operation = detail::Operation::unregister_address;
    frame.handle = handle;
    auto result = detail::client_command(impl_->state, std::move(frame));
    if (!result.ok())
        return Status::failure(*result.error);
    {
        std::lock_guard guard(impl_->state.mutex);
        auto found = impl_->state.handles.find(handle);
        if (found != impl_->state.handles.end())
        {
            impl_->state.inbox.erase(found->second);
            impl_->state.handles.erase(found);
        }
        impl_->state.ready.notify_all();
    }
    return Status::success(true);
}

void Client::close() noexcept
{
    if (!impl_)
        return;
    impl_->state.running = false;
    impl_->state.ready.notify_all();
    if (impl_->reader.joinable())
    {
#if defined(_WIN32)
        auto interrupted = ::message_hub::detail::windows::transport_interrupt(impl_->reader, impl_->state.transport->native);
#elif defined(__linux__)
        auto interrupted = ::message_hub::detail::linux_transport::transport_interrupt(impl_->reader, impl_->state.transport->native);
#endif
        (void)interrupted; // close() is noexcept; read_error remains available on the client.
        impl_->reader.join();
    }
    impl_->state.transport.reset();
}
} // namespace message_hub
