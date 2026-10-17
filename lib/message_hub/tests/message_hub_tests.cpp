#include <message_hub/message_hub.h>
#include <cassert>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>
#include <latch>
#include <vector>
#ifdef _WIN32
#include <windows.h>
#else
#include <unistd.h>
#endif

using message_hub::Client;
using message_hub::MessageKind;
using message_hub::Server;

namespace {
template <typename T>
T expect(message_hub::Result<T> result) {
    if (!result.ok()) {
        std::cerr << result.error->operation << ": " << result.error->message << '\n';
        throw std::runtime_error("Expected success");
    }
    return std::move(*result.value);
}

void require(bool ok, const char* message) {
    if (!ok) throw std::runtime_error(message);
}
}

int main() {
    try {
#ifdef _WIN32
        const std::string endpoint = R"(\\.\pipe\message_hub_test_)" + std::to_string(GetCurrentProcessId());
#else
        const std::string endpoint = "/tmp/message_hub_test_" + std::to_string(getpid()) + ".sock";
#endif
        message_hub::Config config;
        config.endpoint = endpoint;
        config.workers = 3;
        config.ack_timeout = std::chrono::milliseconds(220);
        config.max_queued_per_address = 16;
        config.max_inflight_per_worker = 2;
        Server server(config);
        expect(server.start());
#ifdef _WIN32
        // The Hub has one currently pending accept instance, but Host, Plugin
        // Service and Session Workers connect concurrently at startup. Every
        // client must be able to complete the named-pipe availability handshake
        // instead of failing spuriously with Win32 ERROR_PIPE_BUSY (231).
        constexpr std::size_t burst_count = 24;
        std::latch begin_burst(1);
        std::vector<std::unique_ptr<Client>> burst_clients(burst_count);
        std::vector<std::string> burst_failures(burst_count);
        std::vector<std::thread> burst_threads;
        for (std::size_t i = 0; i < burst_count; ++i) {
            burst_threads.emplace_back([&, i] {
                begin_burst.wait();
                auto connected = Client::connect(endpoint);
                if (connected.ok()) burst_clients[i] = std::move(*connected.value);
                else burst_failures[i] = connected.error->message;
            });
        }
        begin_burst.count_down();
        for (auto& thread : burst_threads) thread.join();
        for (auto& failure : burst_failures)
            require(failure.empty(), "Burst client could not connect to an available Hub");
        for (auto& client : burst_clients) client->close();
        burst_clients.clear();

        const auto missing = Client::connect(
            R"(\\.\pipe\message_hub_absent_)" + std::to_string(GetCurrentProcessId()));
        require(!missing.ok() && missing.error->message == "CreateFileW failed",
                "Native connect failure must retain API name in HHError.message");
#endif
        auto receiver = expect(Client::connect(endpoint));
        const auto host = expect(receiver->register_address("host.send"));
        auto sender = expect(Client::connect(endpoint));
        const auto sender_reply = expect(sender->register_address("chat.reply"));
        const auto second = expect(receiver->register_address("host.audit"));
        require(!receiver->register_address("host.send").ok(), "Duplicate address accepted");
        require(!receiver->register_address("ipc.control").ok(), "Control address claimed");
        const message_hub::Bytes binary{0, 1, 2, 0xff, 0xc3, 0, 0x80};
        auto not_found = sender->send("missing.address", binary);
        require(!not_found.ok() && not_found.error->type == "address_not_found", "Invalid target accepted");
        auto wrong_reply = sender->send("host.send", binary, "host.audit");
        require(!wrong_reply.ok() && wrong_reply.error->type == "permission_denied", "Spoofed reply address accepted");
        auto id = expect(sender->send("host.send", binary, "chat.reply"));
        auto accepted = expect(sender->receive(sender_reply, 1200));
        require(accepted.kind == MessageKind::receipt && accepted.status == "accepted" &&
                accepted.message_id == id, "Expected accepted receipt");
        auto data = expect(receiver->receive(host, 1200));
        require(data.kind == MessageKind::data && data.message_id == id &&
                data.payload == binary, "Incorrect binary data delivery");
        auto delivered = expect(sender->receive(sender_reply, 1200));
        require(delivered.status == "delivered" && delivered.message_id == id, "Missing delivered receipt");
        for (int i = 0; i < 8; ++i) {
            message_hub::Bytes payload{static_cast<std::uint8_t>(i)};
            auto seq_id = expect(sender->send("host.send", payload));
            auto received = expect(receiver->receive(host, 1500));
            require(received.kind == MessageKind::data && received.message_id == seq_id &&
                    received.payload == payload, "Address message ordering violated");
        }
        auto missing_ack = expect(sender->send("host.send", binary, "chat.reply"));
        auto accepted_timeout = expect(sender->receive(sender_reply, 1000));
        require(accepted_timeout.status == "accepted" && accepted_timeout.message_id == missing_ack, "Timeout message not accepted");
        auto unconfirmed = expect(sender->receive(sender_reply, 2000));
        require(unconfirmed.status == "unconfirmed" && unconfirmed.message_id == missing_ack, "Missing timeout receipt");
        require(expect(receiver->unregister(second)), "Unregister failed");
        require(!receiver->receive(second, 0).ok(), "Unregistered handle received");
        require(expect(receiver->unregister(host)), "Unregister failed");
        require(!sender->send("host.send", binary).ok(), "Unregistered destination accepted");
        // Exercise shutdown with two connected clients blocked in their read loops.
        server.stop();
        sender->close();
        receiver->close();
        std::cout << "message_hub_protocol: PASS\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "message_hub_protocol: FAIL: " << e.what() << "\n";
        return 1;
    }
}
