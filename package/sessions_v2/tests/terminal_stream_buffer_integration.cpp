#include "../executable/terminal_runtime/live_stream.h"
#include <message_hub/message_hub.h>
#include <Windows.h>
#include <chrono>
#include <thread>
#include <nlohmann/json.hpp>
#include <iostream>
#include <vector>
#include <memory>
#include <stdexcept>
#include <string>

int main()
{
    try
    {
        const std::string address =
            R"(\\.\pipe\hh-terminal-backlog-)" + std::to_string(GetCurrentProcessId());
        message_hub::Config config;
        config.endpoint = address;
        config.workers = 2;
        message_hub::Server server(config);
        if (!server.start().ok())
            throw std::runtime_error("Message Hub server failed to start");
        auto source = message_hub::Client::connect(address);
        auto target = message_hub::Client::connect(address);
        if (!source.ok() || !target.ok())
            throw std::runtime_error("Message Hub clients failed to connect");
        auto publisher = std::shared_ptr<message_hub::Client>(std::move(*source.value));
        const auto& reader = *target.value;
        const std::string destination = "terminal.backlog.test";
        const auto registered = reader->register_address(destination);
        if (!registered.ok())
            throw std::runtime_error("Terminal stream address registration failed");

        auto stream = std::make_shared<sessions_v2_terminal::LiveStream>();
        // Native process produces all frames BEFORE Host registers a subscriber.
        const std::string ansi = "\x1b[31mEARLY\x1b[0m";
        stream->publish("term-a", ansi, false);
        stream->publish("term-a", {}, true);
        stream->subscribe(publisher, destination);

        const auto frame = [&](const std::string& kind)
        {
            for (;;)
            {
                auto incoming = reader->receive(*registered.value, 4000);
                if (!incoming.ok())
                    throw std::runtime_error("Terminal stream receive timeout");
                if (incoming.value->kind != message_hub::MessageKind::data)
                    continue;
                const auto decoded = nlohmann::json::from_cbor(incoming.value->payload);
                if (decoded.at("kind") != kind)
                    throw std::runtime_error("Wrong stream frame order");
                return decoded;
            }
        };
        frame("connected");
        const auto output = frame("output");
        if (output.at("terminalId") != "term-a" || output.contains("commandId") ||
            std::string(output.at("bytes").get_binary().begin(), output.at("bytes").get_binary().end()) !=
                ansi)
            throw std::runtime_error("Pre-subscription ANSI was lost or corrupted");
        const auto ended = frame("completed");
        if (ended.at("terminalId") != "term-a" || ended.contains("commandId"))
            throw std::runtime_error("Pre-subscription completion was lost");
        // A Host registers one Hub address per command; late subscribers
        // replay all output and completion, not another
        // terminal's frames, even when both terminal processes overlap in time.
        const std::string command_one = "terminal.backlog.command.1";
        const std::string command_two = "terminal.backlog.command.2";
        const auto first = reader->register_address(command_one);
        const auto second = reader->register_address(command_two);
        if (!first.ok() || !second.ok())
            throw std::runtime_error("Cannot register command-scoped stream addresses");
        stream->publish("term-b-1", "FIRST", false);
        stream->publish("term-b-2", "SECOND", false);
        stream->subscribe_command(publisher, "term-b-1", command_one);
        const auto receive_command = [&](const std::string& handle, const std::string& kind)
        {
            for (;;)
            {
                auto incoming = reader->receive(handle, 4000);
                if (!incoming.ok())
                    throw std::runtime_error("Command stream timed out");
                if (incoming.value->kind != message_hub::MessageKind::data)
                    continue;
                const auto decoded = nlohmann::json::from_cbor(incoming.value->payload);
                if (decoded.at("kind") != kind)
                    throw std::runtime_error("Incorrect command frame order: " + decoded.dump());
                return decoded;
            }
        };
        receive_command(*first.value, "connected");
        const auto initial = receive_command(*first.value, "snapshot");
        if (initial.at("terminalId") != "term-b-1" || initial.at("completed") != false ||
            std::string(initial.at("bytes").get_binary().begin(), initial.at("bytes").get_binary().end()) !=
                "FIRST")
            throw std::runtime_error("Command snapshot not replayed correctly");
        stream->publish("term-b-1", "+END", false);
        stream->publish("term-b-2", "+INDEPENDENT", false);
        stream->publish("term-b-1", {}, true);
        stream->publish("term-b-2", {}, true);
        const auto delta = receive_command(*first.value, "output");
        if (delta.at("terminalId") != "term-b-1" ||
            std::string(delta.at("bytes").get_binary().begin(), delta.at("bytes").get_binary().end()) !=
                "+END")
            throw std::runtime_error("Terminal command address mixed output");
        if (receive_command(*first.value, "completed").at("terminalId") != "term-b-1")
            throw std::runtime_error("Wrong native command completed");
        stream->subscribe_command(publisher, "term-b-2", command_two);
        receive_command(*second.value, "connected");
        const auto restored = receive_command(*second.value, "snapshot");
        if (restored.at("terminalId") != "term-b-2" || restored.at("completed") != true ||
            std::string(restored.at("bytes").get_binary().begin(), restored.at("bytes").get_binary().end()) !=
                "SECOND+INDEPENDENT")
            throw std::runtime_error("Late command completion did not replay to original ID");
        // The tool-result deadline uses a separate native completion signal,
        // with no polling or PTY output transferred to the waiting Session.
        auto completion_stream = std::make_shared<sessions_v2_terminal::LiveStream>();
        const auto early_address = std::string("terminal.backlog.completion.early");
        auto early_handle = reader->register_address(early_address);
        if (!early_handle.ok())
            throw std::runtime_error("Cannot register early completion address");
        const auto began = std::chrono::steady_clock::now();
        completion_stream->subscribe_completion(publisher, "term-native", early_address, 2000);
        std::thread native_finisher(
            [completion_stream]
            {
                std::this_thread::sleep_for(std::chrono::milliseconds(85));
                completion_stream->publish("term-native", {}, true);
            });
        auto signaled = reader->receive(*early_handle.value, 2000);
        native_finisher.join();
        if (!signaled.ok() || signaled.value->kind != message_hub::MessageKind::data)
            throw std::runtime_error("Early native completion was not received");
        const auto signal_packet = nlohmann::json::from_cbor(signaled.value->payload);
        const auto elapsed =
            std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - began)
                .count();
        if (signal_packet.value("kind", std::string{}) != "completed" ||
            signal_packet.value("terminalId", std::string{}) != "term-native" ||
            signal_packet.contains("commandId") || elapsed >= 1800)
            throw std::runtime_error("Native completion must wake before the deadline");
        const auto late_address = std::string("terminal.backlog.completion.late");
        auto late_handle = reader->register_address(late_address);
        if (!late_handle.ok())
            throw std::runtime_error("Cannot register late completion address");
        completion_stream->subscribe_completion(publisher, "term-native", late_address, 1500);
        auto replay = reader->receive(*late_handle.value, 1500);
        if (!replay.ok() || replay.value->kind != message_hub::MessageKind::data ||
            nlohmann::json::from_cbor(replay.value->payload).value("kind", std::string{}) != "completed")
            throw std::runtime_error("Completion preceding subscription was lost");
        completion_stream->close();
        // Owner shutdown must flush a command's final queued frames before
        // terminating the native sender; Host persists only on completed.
        const auto closing_handle = reader->register_address("terminal.backlog.command.shutdown");
        if (!closing_handle.ok())
            throw std::runtime_error("Could not register shutdown drain address");
        stream->subscribe_command(publisher, "term-c", "terminal.backlog.command.shutdown");
        receive_command(*closing_handle.value, "connected");
        receive_command(*closing_handle.value, "snapshot");
        stream->publish("term-c", "BEFORE_SHUTDOWN", false);
        stream->publish("term-c", {}, true);
        stream->close();
        const auto drained = receive_command(*closing_handle.value, "output");
        const auto ended_during_close = receive_command(*closing_handle.value, "completed");
        if (ended_during_close.contains("commandId") ||
            std::string(drained.at("bytes").get_binary().begin(), drained.at("bytes").get_binary().end()) !=
                "BEFORE_SHUTDOWN")
            throw std::runtime_error("Owner shutdown dropped command completion");
        // Regression: no 512 KiB snapshot truncation, no 2 MiB queue
        // overflow, and no loss when replay exceeds one Hub wire frame.
        const std::string full_output(18 * 1024 * 1024 + 91, 'X');
        const std::string full_address = "terminal.backlog.command.full";
        auto full_handle = reader->register_address(full_address);
        if (!full_handle.ok())
            throw std::runtime_error("Full stream address registration failed");
        auto full_stream = std::make_shared<sessions_v2_terminal::LiveStream>();
        full_stream->publish("term-full", full_output, true);
        full_stream->subscribe_command(publisher, "term-full", full_address);
        auto full_frame = [&](const std::string& kind)
        {
            for (;;)
            {
                auto incoming = reader->receive(*full_handle.value, 12000);
                if (!incoming.ok())
                    throw std::runtime_error("Full stream receive failed");
                if (incoming.value->kind != message_hub::MessageKind::data)
                    continue;
                const auto decoded = nlohmann::json::from_cbor(incoming.value->payload);
                if (decoded.at("kind") != kind)
                    throw std::runtime_error("Full stream frame order mismatch");
                return decoded;
            }
        };
        full_frame("connected");
        auto first_chunk = full_frame("snapshot");
        if (first_chunk.at("completed").get<bool>())
            throw std::runtime_error("Chunked replay signaled completion too early");
        std::string full_restored(first_chunk.at("bytes").get_binary().begin(),
                                  first_chunk.at("bytes").get_binary().end());
        while (full_restored.size() < full_output.size())
        {
            auto next = full_frame("output");
            full_restored.append(next.at("bytes").get_binary().begin(), next.at("bytes").get_binary().end());
        }
        full_frame("completed");
        if (full_restored != full_output)
            throw std::runtime_error("Large command output was truncated or reordered");
        full_stream->close();
        const auto shared_handle = reader->register_address("terminal.backlog.shared.full");
        if (!shared_handle.ok())
            throw std::runtime_error("Shared stream address registration failed");
        auto shared_stream = std::make_shared<sessions_v2_terminal::LiveStream>();
        const std::string shared_output(3 * 1024 * 1024 + 37, 'S');
        shared_stream->publish("term-shared", shared_output, false);
        shared_stream->publish("term-shared", {}, true);
        shared_stream->subscribe(publisher, "terminal.backlog.shared.full");
        for (const std::string& kind : {"connected", "output", "completed"})
        {
            for (;;)
            {
                const auto incoming = reader->receive(*shared_handle.value, 12000);
                if (!incoming.ok())
                    throw std::runtime_error("Shared stream receive failed");
                if (incoming.value->kind != message_hub::MessageKind::data)
                    continue;
                const auto packet = nlohmann::json::from_cbor(incoming.value->payload);
                if (packet.at("kind") != kind)
                    throw std::runtime_error("Shared stream frame order mismatch");
                if (kind == "output")
                {
                    const auto& output = packet.at("bytes").get_binary();
                    if (std::string(output.begin(), output.end()) != shared_output)
                        throw std::runtime_error("Shared backlog lost output bytes");
                }
                break;
            }
        }
        shared_stream->close();
        std::cout << "TERMINAL_PRE_SUBSCRIPTION_REPLAY_PASS\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
