#include "../src/tool/terminal/reply_frames.h"
#include <message_hub/message_hub.h>
#include <Windows.h>
#include <iostream>
#include <stdexcept>
#include <string>

int main()
{
    using namespace sessions_v2::detail;
    try
    {
        const std::string endpoint =
            R"(\\.\pipe\hh-terminal-reply-test-)" + std::to_string(GetCurrentProcessId());
        message_hub::Config config;
        config.endpoint = endpoint;
        config.workers = 2;
        message_hub::Server server(config);
        if (!server.start().ok())
            throw std::runtime_error("Cannot start Terminal reply test Hub");
        auto writer = message_hub::Client::connect(endpoint);
        auto reader = message_hub::Client::connect(endpoint);
        if (!writer.ok() || !reader.ok())
            throw std::runtime_error("Cannot connect Terminal reply test clients");
        const std::string address = "terminal.reply.test";
        const auto handle = (*reader.value)->register_address(address);
        if (!handle.ok())
            throw std::runtime_error("Cannot register Terminal reply test address");

        auto receive = [&](TerminalReplyAssembler& assembler, bool expect_chunks)
        {
            std::size_t chunks = 0;
            for (;;)
            {
                auto frame = (*reader.value)->receive(*handle.value, 30000);
                if (!frame.ok())
                    throw std::runtime_error("Terminal reply test receive failed");
                if (frame.value->kind != message_hub::MessageKind::data)
                    continue;
                const auto envelope = nlohmann::json::from_cbor(frame.value->payload);
                if (envelope.contains("terminal_reply_chunk"))
                    ++chunks;
                auto complete = assembler.accept(frame.value->payload);
                if (complete)
                {
                    if (expect_chunks && chunks < 2)
                        throw std::runtime_error("Reply was not split into multiple packets");
                    if (!expect_chunks && chunks)
                        throw std::runtime_error("Small reply was unexpectedly wrapped");
                    return *complete;
                }
            }
        };

        const nlohmann::json ordinary{
            {"request_id", "small"}, {"ok", true}, {"value", {{"exitCode", 4}}}, {"error", nullptr}};
        if (!send_terminal_reply(**writer.value, address, ordinary).ok())
            throw std::runtime_error("Cannot send small Terminal reply");
        TerminalReplyAssembler small_assembler("small");
        if (receive(small_assembler, false) != ordinary)
            throw std::runtime_error("Original Terminal reply was altered");

        const nlohmann::json large{
            {"request_id", "large"},
            {"ok", true},
            {"value", {{"output", std::string(18 * 1024 * 1024, 'x')}, {"exitCode", 2}}},
            {"error", nullptr}};
        if (!send_terminal_reply(**writer.value, address, large).ok())
            throw std::runtime_error("Cannot send large Terminal reply");
        TerminalReplyAssembler large_assembler("large");
        if (receive(large_assembler, true) != large)
            throw std::runtime_error("Large Terminal reply was corrupted");

        const auto invalid = nlohmann::json::to_cbor({{"terminal_reply_chunk", 1},
                                                      {"request_id", "large"},
                                                      {"index", 1},
                                                      {"total_bytes", 10 * 1024 * 1024},
                                                      {"final", false},
                                                      {"bytes", nlohmann::json::binary({1, 2})}});
        bool rejected = false;
        try
        {
            TerminalReplyAssembler broken("large");
            (void)broken.accept(invalid);
        }
        catch (const std::runtime_error&)
        {
            rejected = true;
        }
        if (!rejected)
            throw std::runtime_error("Out-of-order Terminal frame was accepted");

        std::cout << "Terminal large reply Message Hub roundtrip PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "terminal_reply_frames_test: " << error.what() << '\n';
        return 1;
    }
}
