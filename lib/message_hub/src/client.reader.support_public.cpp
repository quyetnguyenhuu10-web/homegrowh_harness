#include "client.reader.support_public.h"
#include "transport_read.h"
#include <utility>
namespace message_hub::detail {
void client_read_loop(ClientState& state) {
    while (state.running) {
        auto result = transport_read(*state.transport);
        if (!result.ok()) {
            std::lock_guard guard(state.mutex);
            state.read_error = std::move(result.error);
            state.running = false;
            state.ready.notify_all();
            return;
        }
        try {
            const auto& frame = *result.value;
            std::lock_guard guard(state.mutex);
            if (frame.kind == FrameKind::result) {
                state.results.insert_or_assign(frame.request_id, frame);
            } else if (frame.kind == FrameKind::data) {
                Message message;
                message.kind = MessageKind::data;
                message.address = frame.address;
                message.message_id = frame.message_id;
                message.payload = frame.payload;
                state.inbox[message.address].push_back(std::move(message));
            } else if (frame.kind == FrameKind::receipt) {
                Message message;
                message.kind = MessageKind::receipt;
                message.address = frame.address;
                message.message_id = frame.message_id;
                message.status = frame.status;
                state.inbox[message.address].push_back(std::move(message));
            } else {
                state.read_error = failure("receive", "protocol_error", "Unknown frame type");
                state.running = false;
                state.ready.notify_all();
                return;
            }
            state.ready.notify_all();
        } catch (const std::exception& e) {
            std::lock_guard guard(state.mutex);
            state.read_error = failure("receive", "protocol_error", e.what());
            state.running = false;
            state.ready.notify_all();
            return;
        }
    }
}
}
