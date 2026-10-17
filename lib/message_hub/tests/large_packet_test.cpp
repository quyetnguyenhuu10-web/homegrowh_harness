#include <message_hub/message_hub.h>

#include <cstddef>
#include <cstdint>
#include <iostream>
#include <stdexcept>
#include <string>
#include <utility>

#ifdef _WIN32
#include <Windows.h>
#else
#include <unistd.h>
#endif

namespace
{
    template <typename T> T value(message_hub::Result<T> result)
    {
        if (!result.ok()) throw std::runtime_error(result.error->operation + ": "
            + result.error->message);
        return std::move(*result.value);
    }

    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }
}

int main()
{
    try
    {
#ifdef _WIN32
        const std::string endpoint = R"(\\.\pipe\hh-large-hub-)" + std::to_string(GetCurrentProcessId());
#else
        const std::string endpoint = "/tmp/hh-large-hub-" + std::to_string(getpid()) + ".sock";
#endif
        message_hub::Config config;
        config.endpoint = endpoint;
        config.workers = 2;
        config.ack_timeout = std::chrono::seconds(15);
        message_hub::Server server(config);
        (void)value(server.start());
        auto receiver = value(message_hub::Client::connect(endpoint));
        const auto handle = value(receiver->register_address("computer.screenshot.reply"));
        auto sender = value(message_hub::Client::connect(endpoint));

        // A PNG near the 10 MiB image limit becomes roughly 13.3 MiB once
        // encoded for the model, so exercise the real OS transport above 1 MiB.
        message_hub::Bytes screenshot(13 * 1024 * 1024, 0x5A);
        const auto id = value(sender->send("computer.screenshot.reply", screenshot));
        auto packet = value(receiver->receive(handle, 15000));
        require(packet.kind == message_hub::MessageKind::data,
            "large Message Hub packet was not delivered as data");
        require(packet.message_id == id && packet.payload == screenshot,
            "large Message Hub packet lost its content or correlation");

        // The frame limit still includes all envelope bytes and stays bounded.
        message_hub::Bytes oversized(16 * 1024 * 1024, 0x5A);
        require(!sender->send("computer.screenshot.reply", oversized).ok(),
            "Message Hub accepted an oversized frame");
        std::cout << "13 MiB screenshot-size Message Hub delivery PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "message_hub_large_packet: " << error.what() << '\n';
        return 1;
    }
}
