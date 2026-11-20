#include "server.connection.support_public.h"
#include "validate_address.h"
#include "register_address.h"
#include "enqueue_message.h"
#include "remove_addresses.h"
#include "acknowledge.h"
#if defined(_WIN32)
#include "windows/transport_read.h"
#elif defined(__linux__)
#include "linux/transport_read.h"
#endif
#if defined(_WIN32)
#include "windows/transport_write.h"
#elif defined(__linux__)
#include "linux/transport_write.h"
#endif
#include <iostream>

namespace message_hub::detail
{
namespace
{
void report(const Error& error)
{
    std::cerr << error.source << ':' << error.operation << ':' << error.type << ": " << error.message
              << std::endl;
}
void receipt(const Receipt& r)
{
    Frame packet;
    packet.kind = FrameKind::receipt;
    packet.address = r.address;
    packet.message_id = r.id;
    packet.status = r.status;
#if defined(_WIN32)
    if (auto result = ::message_hub::detail::windows::transport_write(*r.target, packet); !result.ok())
#elif defined(__linux__)
    if (auto result = ::message_hub::detail::linux_transport::transport_write(*r.target, packet); !result.ok())
#endif
        report(*result.error);
}
} // namespace

void serve_connection(HubState& state, const std::shared_ptr<Transport>& conn)
{
    while (state.running)
    {
#if defined(_WIN32)
        auto input = ::message_hub::detail::windows::transport_read(*conn);
#elif defined(__linux__)
        auto input = ::message_hub::detail::linux_transport::transport_read(*conn);
#endif
        if (!input.ok())
        {
            if (state.running && input.error->type != "connection_closed")
                report(*input.error);
            break;
        }
        auto& frame = *input.value;
        if (frame.kind != FrameKind::command)
        {
            report(failure("receive_command", "protocol_error", "Expected binary command frame"));
            break;
        }
        if (frame.operation == Operation::ack)
        {
            auto ack = acknowledge(state, conn, frame.message_id);
            if (!ack.ok())
                report(*ack.error);
            else if (*ack.value)
                receipt(**ack.value);
            continue;
        }
        Frame response;
        response.kind = FrameKind::result;
        response.operation = frame.operation;
        response.request_id = frame.request_id;
        std::optional<Enqueued> enqueued;
        try
        {
            switch (frame.operation)
            {
            case Operation::register_address:
            {
                auto check = validate_address(frame.address);
                if (!check.ok())
                    response.error = *check.error;
                else
                {
                    auto registered = register_address(state, conn, frame.address);
                    if (registered.ok())
                        response.handle = *registered.value;
                    else
                        response.error = *registered.error;
                }
                break;
            }
            case Operation::send:
            {
                auto result = enqueue_message(state, conn, frame.address, frame.payload, frame.reply_address);
                if (result.ok())
                {
                    enqueued = std::move(*result.value);
                    response.message_id = enqueued->id;
                }
                else
                    response.error = *result.error;
                break;
            }
            case Operation::unregister_address:
            {
                auto removed = remove_addresses(state, conn, frame.handle);
                if (removed.ok())
                {
                    for (const auto& item : *removed.value)
                        receipt(item);
                }
                else
                    response.error = *removed.error;
                break;
            }
            default:
                response.error = failure("receive_command", "protocol_error", "Unknown command");
                break;
            }
        }
        catch (const std::exception& exception)
        {
            response.error = failure("receive_command", "protocol_error", exception.what());
        }
        response.ok = !response.error;
#if defined(_WIN32)
        if (auto written = ::message_hub::detail::windows::transport_write(*conn, response); !written.ok())
#elif defined(__linux__)
        if (auto written = ::message_hub::detail::linux_transport::transport_write(*conn, response); !written.ok())
#endif
        {
            report(*written.error);
            break;
        }
        if (enqueued)
        {
            if (enqueued->accepted)
                receipt(*enqueued->accepted);
            state.workers[enqueued->worker]->ready_cv.notify_one();
        }
    }
    const auto removed = remove_addresses(state, conn, std::nullopt);
    if (removed.ok())
        for (const auto& item : *removed.value)
            receipt(item);
    conn->stopped = true;
}
} // namespace message_hub::detail
