#include <message_hub/message_hub.h>
#include "binary_stdio.shared_leaf.h"
#include "wire_frame.shared_leaf.h"
#include <atomic>
#include <csignal>
#include <exception>
#include <thread>

namespace {
std::atomic<bool> stop_requested{false};
void stop_signal(int) { stop_requested = true; }
}

int main(int argc, char** argv) {
    message_hub::executable::configure_binary_stdio();
    message_hub::executable::Output output;
    message_hub::detail::Frame ready;
    ready.kind = message_hub::detail::FrameKind::ready;
    auto publish_ready = [&] {
        auto encoded = message_hub::detail::encode_frame(ready);
        return encoded.ok() && output.write(*encoded.value);
    };
    if (argc < 3 || argc > 6) {
        ready.ok = false;
        ready.error = message_hub::executable::invalid(
            "arguments", "Expected <endpoint> <workers> [max_queued] [max_inflight] [ack_timeout_ms]");
        publish_ready();
        return 2;
    }
    message_hub::Config config;
    try {
        config.endpoint = argv[1];
        config.workers = std::stoull(argv[2]);
        if (argc > 3) config.max_queued_per_address = std::stoull(argv[3]);
        if (argc > 4) config.max_inflight_per_worker = std::stoull(argv[4]);
        if (argc > 5) config.ack_timeout = std::chrono::milliseconds(std::stoll(argv[5]));
    } catch (const std::exception& e) {
        ready.ok = false;
        ready.error = message_hub::executable::invalid("arguments", e.what());
        publish_ready();
        return 2;
    }
    message_hub::Server server(config);
    auto started = server.start();
    if (!started.ok()) {
        ready.ok = false;
        ready.error = *started.error;
        publish_ready();
        return 1;
    }
    ready.address = config.endpoint;
    ready.workers = static_cast<std::uint32_t>(config.workers);
    publish_ready();
    std::signal(SIGINT, stop_signal);
    std::signal(SIGTERM, stop_signal);
    // A Host-owned server must not become an orphan if its parent disappears.
    // Standalone interactive invocations still stop normally on Ctrl+C.
    std::thread([] {
        unsigned char byte;
        while (std::fread(&byte, 1, 1, stdin) == 1) {}
        stop_requested = true;
    }).detach();
    while (!stop_requested) std::this_thread::sleep_for(std::chrono::milliseconds(100));
    server.stop();
    return 0;
}
