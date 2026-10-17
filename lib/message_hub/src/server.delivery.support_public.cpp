#include "server.delivery.support_public.h"
#include "take_message.h"
#include "finish_send.h"
#include "expire_messages.h"
#include "transport_write.h"
#include <iostream>

namespace message_hub::detail {
void deliver_worker(HubState& state, std::size_t worker) {
    auto receipt = [&](const Receipt& r) {
        Frame frame;
        frame.kind = FrameKind::receipt;
        frame.address = r.address;
        frame.message_id = r.id;
        frame.status = r.status;
        auto outcome = transport_write(*r.target, frame);
        if (!outcome.ok()) std::cerr << outcome.error->message << std::endl;
    };
    for (;;) {
        if (!state.running) return;
        for (const auto& r : expire_messages(state, worker)) receipt(r);
        auto pending = take_message(state, worker);
        if (pending) {
            Frame frame;
            frame.kind = FrameKind::data;
            frame.address = pending->address;
            frame.message_id = pending->id;
            frame.payload = pending->payload;
            auto outcome = transport_write(*pending->target, frame);
            auto completion = finish_send(state, pending, outcome.ok());
            if (!outcome.ok()) std::cerr << outcome.error->message << std::endl;
            if (completion) receipt(*completion);
            continue;
        }
        {
            std::unique_lock guard(state.mutex);
            // Timed wait enforces ACK deadlines, not receive() polling.
            state.workers[worker]->ready_cv.wait_for(guard, std::chrono::milliseconds(50));
            if (!state.running) return;
        }
    }
}
}
