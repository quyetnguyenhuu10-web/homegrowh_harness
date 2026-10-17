#include <message_hub/message_hub.h>
#include "binary_stdio.shared_leaf.h"
#include "wire_frame.shared_leaf.h"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <exception>
#include <thread>

namespace {
using namespace message_hub;
using namespace message_hub::detail;
using namespace message_hub::executable;
using Clock = std::chrono::steady_clock;

struct ProtocolOutput {
    message_hub::executable::Output binary;
    bool write(const Frame& frame) {
        auto encoded = encode_frame(frame);
        return encoded.ok() && binary.write(*encoded.value);
    }
    void success(std::uint64_t id, Operation op, Frame value = {}) {
        value.kind = FrameKind::result;
        value.operation = op;
        value.request_id = id;
        value.ok = true;
        write(value);
    }
    void error(std::uint64_t id, Operation op, const Error& failure) {
        Frame frame;
        frame.kind = FrameKind::result;
        frame.operation = op;
        frame.request_id = id;
        frame.ok = false;
        frame.error = failure;
        write(frame);
    }
};

struct Receiver {
    std::atomic<bool> stopping{false};
    std::atomic<bool> active{false};
    std::thread task;
    void join() {
        stopping = true;
        if (task.joinable()) task.join();
        active = false;
    }
    void start(Client& client, ProtocolOutput& out, std::uint64_t id,
               std::string handle, std::int64_t timeout_ms) {
        if (task.joinable()) task.join();
        active = true;
        task = std::thread([this, &client, &out, id,
                            handle = std::move(handle), timeout_ms] {
            try {
                const auto deadline = timeout_ms >= 0
                    ? Clock::now() + std::chrono::milliseconds(timeout_ms)
                    : Clock::time_point::max();
                for (;;) {
                    if (stopping) {
                        active = false;
                        out.error(id, Operation::receive, invalid("receive", "Client is closing"));
                        break;
                    }
                    const auto now = Clock::now();
                    const auto remaining = deadline <= now ? 0LL :
                        std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
                    const auto slice = timeout_ms < 0 ? 100LL : std::min(100LL, remaining);
                    auto received = client.receive(handle, slice);
                    if (received.ok()) {
                        Frame response;
                        response.address = received.value->address;
                        response.message_id = received.value->message_id;
                        response.kind = FrameKind::data;
                        if (received.value->kind == MessageKind::data)
                            response.payload = std::move(received.value->payload);
                        else {
                            response.kind = FrameKind::receipt;
                            response.status = received.value->status;
                        }
                        response.request_id = id;
                        // Receive returns a typed data/receipt frame correlated by request ID.
                        // Release the pending slot BEFORE publishing the result.
                        // The caller may immediately request another receive as soon
                        // as it observes this frame; the old ordering raced there.
                        active = false;
                        out.write(response);
                        break;
                    }
                    if (received.error->type != "timeout" || timeout_ms == 0 ||
                        (timeout_ms >= 0 && Clock::now() >= deadline)) {
                        active = false;
                        out.error(id, Operation::receive, *received.error);
                        break;
                    }
                }
            } catch (const std::exception& e) {
                active = false;
                out.error(id, Operation::receive,
                          {"message_hub_client", "receive", "exception", e.what(), {}, {}});
            }
            active = false;
        });
    }
};
}

int main(int argc, char** argv) {
    configure_binary_stdio();
    ProtocolOutput output;
    Frame ready;
    ready.kind = FrameKind::ready;
    if (argc != 2 || !argv[1] || argv[1][0] == '\0') {
        ready.ok = false;
        ready.error = invalid("connect", "Expected nonempty IPC endpoint argument");
        output.write(ready);
        return 2;
    }
    auto connected = Client::connect(argv[1]);
    if (!connected.ok()) {
        ready.ok = false;
        ready.error = *connected.error;
        output.write(ready);
        return 1;
    }
    auto client = std::move(*connected.value);
    ready.address = argv[1];
    output.write(ready);

    Receiver receiver;
    for (;;) {
        auto input_frame = input();
        if (!input_frame.ok()) {
            output.error(0, Operation::none, *input_frame.error);
            break;
        }
        if (!*input_frame.value) break;
        auto decoded = decode_frame(**input_frame.value);
        if (!decoded.ok()) {
            output.error(0, Operation::none, *decoded.error);
            continue;
        }
        const auto& request = *decoded.value;
        if (request.kind != FrameKind::command) {
            output.error(request.request_id, request.operation,
                         invalid("request", "Expected command frame"));
            continue;
        }
        try {
            switch (request.operation) {
            case Operation::register_address: {
                auto result = client->register_address(request.address);
                if (!result.ok()) output.error(request.request_id, request.operation, *result.error);
                else {
                    Frame reply;
                    reply.handle = *result.value;
                    reply.address = request.address;
                    output.success(request.request_id, request.operation, std::move(reply));
                }
                break;
            }
            case Operation::send: {
                std::optional<std::string> reply_address;
                if (!request.reply_address.empty()) reply_address = request.reply_address;
                auto result = client->send(request.address, request.payload, reply_address);
                if (!result.ok()) output.error(request.request_id, request.operation, *result.error);
                else {
                    Frame reply;
                    reply.message_id = *result.value;
                    output.success(request.request_id, request.operation, std::move(reply));
                }
                break;
            }
            case Operation::receive: {
                if (request.timeout_ms < -1)
                    output.error(request.request_id, request.operation,
                                 invalid("receive", "Invalid timeout_ms"));
                else if (receiver.active)
                    output.error(request.request_id, request.operation,
                                 {"message_hub_client", "receive", "state_error",
                                  "Receive already pending", {}, {}});
                else receiver.start(*client, output, request.request_id,
                                    request.handle, request.timeout_ms);
                break;
            }
            case Operation::unregister_address: {
                auto result = client->unregister(request.handle);
                if (!result.ok()) output.error(request.request_id, request.operation, *result.error);
                else output.success(request.request_id, request.operation);
                break;
            }
            case Operation::close:
                receiver.join();
                client->close();
                output.success(request.request_id, request.operation);
                return 0;
            default:
                output.error(request.request_id, request.operation,
                             invalid("request", "Unsupported operation"));
            }
        } catch (const std::exception& e) {
            output.error(request.request_id, request.operation,
                         {"message_hub_client", "request", "exception", e.what(), {}, {}});
        }
    }
    receiver.join();
    client->close();
    return 0;
}
