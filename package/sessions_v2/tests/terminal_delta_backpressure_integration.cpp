#include "../executable/terminal_runtime/delta_forwarder.h"
#include <message_hub/message_hub.h>
#include <Windows.h>
#include <atomic>
#include <chrono>
#include <exception>
#include <iostream>
#include <stdexcept>
#include <thread>
#include <nlohmann/json.hpp>

using namespace std::chrono_literals;
using sessions_v2_terminal::DeltaForwarder;

namespace
{
void require(bool ok, const char* message)
{
    if (!ok)
        throw std::runtime_error(message);
}

template<class Predicate>
void await(Predicate predicate, const char* message)
{
    const auto deadline = std::chrono::steady_clock::now() + 4s;
    while (!predicate())
    {
        require(std::chrono::steady_clock::now() < deadline, message);
        std::this_thread::sleep_for(1ms);
    }
}

std::string decode(std::string_view s)
{
    constexpr std::string_view alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    unsigned value = 0, bits = 0;
    for (char c : s)
    {
        if (c == '=')
            break;
        const auto digit = alphabet.find(c);
        require(digit != alphabet.npos, "Invalid base64");
        value = (value << 6) | static_cast<unsigned>(digit);
        bits += 6;
        if (bits >= 8)
        {
            bits -= 8;
            out.push_back(static_cast<char>((value >> bits) & 255));
        }
    }
    return out;
}
}

int main()
{
    try
    {
        message_hub::Config config;
        config.endpoint = R"(\\.\pipe\hh-delta-pressure-)" + std::to_string(GetCurrentProcessId());
        config.workers = 2;
        config.max_queued_per_address = 1;
        config.max_inflight_per_worker = 1;
        config.ack_timeout = 5s;
        message_hub::Server hub(config);
        require(hub.start().ok(), "Hub start");
        auto consumer = message_hub::Client::connect(config.endpoint);
        require(consumer.ok(), "Consumer connect");
        const std::string address = "terminal.delta.test";
        auto handle = (*consumer.value)->register_address(address);
        require(handle.ok(), "Consumer register");
        auto blocker = message_hub::Client::connect(config.endpoint);
        require(blocker.ok(), "Blocker connect");
        DeltaForwarder producer(config.endpoint, address, "fixture");
        for (unsigned cycle = 0; cycle < 2; ++cycle)
        {
            // Fill both the single in-flight slot and single queue slot.
            // Do not ACK until the real forwarder has hit buffer_full.
            unsigned filled = 0;
            await([&] {
                auto result = (*blocker.value)->send(address, message_hub::Bytes{42});
                if (result.ok())
                    ++filled;
                else
                    require(result.error->type == "buffer_full", "Unexpected Hub rejection");
                return filled == 2;
            }, "Could not saturate Hub");
            const auto prior = producer.stats();
            const auto id = "term-cycle-" + std::to_string(cycle);
            std::string expected;
            for (unsigned i = 0; i < 500; ++i)
            {
                std::string part = std::to_string(i) + "\n";
                expected += part;
                producer.publish(id, part, false);
            }
            const std::int64_t start = 1700000000000LL + cycle * 1000;
            const std::int64_t finish = start + 147;
            producer.publish(id, {}, true, std::pair{start, finish});
            producer.publish(id + "-next", "next", false);
            // Exercise both legacy untimed completion and an invalid pair;
            // neither may acquire fabricated or partially populated fields.
            if (cycle == 0)
                producer.publish(id + "-next", {}, true);
            else
                producer.publish(id + "-next", {}, true, std::pair{finish, start});
            await([&] { producer.check(); return producer.stats().retries > prior.retries; },
                  "Producer did not enter congestion fallback");
            require(producer.stats().congested, "Fallback mode not active");
            for (unsigned i = 0; i < filled; ++i)
            {
                auto frame = (*consumer.value)->receive(*handle.value, 3000);
                require(frame.ok() && frame.value->payload == message_hub::Bytes{42},
                        "Blocker order lost");
            }
            std::string output, next;
            unsigned completed = 0;
            while (completed != 2)
            {
                auto frame = (*consumer.value)->receive(*handle.value, 3000);
                require(frame.ok(), "Terminal frame missing");
                const auto j = nlohmann::json::parse(frame.value->payload);
                require(j.at("conversationId") == "fixture", "Conversation identity lost");
                const auto tid = j.at("terminalId").get<std::string>();
                require(tid == (completed == 0 ? id : id + "-next"), "Terminal order changed");
                if (j.at("kind") == "completed")
                {
                    require(j.at("bytesBase64") == "", "Completion has output");
                    if (completed == 0)
                        require(j.at("startedAtMs").is_number_integer() &&
                                j.at("finishedAtMs").is_number_integer() &&
                                j.at("startedAtMs") == start && j.at("finishedAtMs") == finish,
                                "Backpressure altered authoritative completion times");
                    else
                        require(!j.contains("startedAtMs") && !j.contains("finishedAtMs"),
                                "Untimed completion fabricated timestamps");
                    ++completed;
                }
                else
                {
                    require(!j.contains("startedAtMs") && !j.contains("finishedAtMs"),
                            "Output wire acquired completion timestamps");
                    (completed == 0 ? output : next) += decode(j.at("bytesBase64").get<std::string>());
                }
            }
            require(output == expected && next == "next", "Output lost, duplicated or reordered");
            await([&] { producer.check(); return producer.stats().pending_frames == 0; },
                  "Producer did not drain");
            const auto after = producer.stats();
            require(after.recoveries == prior.recoveries + 1 && !after.congested,
                    "Producer did not return to normal");
            require(after.coalesced > prior.coalesced, "Fallback did not coalesce");
            require(after.peak_bytes <= 8 * 1024 * 1024, "RAM budget exceeded");
            std::cout << "cycle=" << cycle << " retries=" << after.retries
                      << " coalesced=" << after.coalesced << " recoveries=" << after.recoveries << "\n";
        }
        // A producer may emit more bytes than the entire RAM budget. Holding
        // the consumer proves that publish() blocks, not that the queue grows.
        unsigned filled = 0;
        await([&] {
            auto result = (*blocker.value)->send(address, message_hub::Bytes{42});
            if (result.ok())
                ++filled;
            else
                require(result.error->type == "buffer_full", "Unexpected Hub rejection");
            return filled == 2;
        }, "Could not saturate Hub for RAM limit test");
        std::atomic<bool> finished{false};
        std::exception_ptr publish_error;
        const std::size_t total_bytes = 10 * 1024 * 1024;
        std::jthread publishing([&] {
            try
            {
                const std::string chunk(64 * 1024, 'q');
                for (std::size_t n = 0; n < total_bytes; n += chunk.size())
                    producer.publish("term-large", chunk, false);
                producer.publish("term-large", {}, true);
            }
            catch (...) { publish_error = std::current_exception(); }
            finished.store(true);
        });
        await([&] { return producer.stats().pending_bytes > 8 * 1024 * 1024 - 128 * 1024; },
              "RAM queue did not fill");
        require(!finished.load(), "Producer did not apply backpressure");
        require(producer.stats().peak_bytes <= 8 * 1024 * 1024, "RAM budget exceeded");
        for (unsigned i = 0; i < filled; ++i)
        {
            auto frame = (*consumer.value)->receive(*handle.value, 3000);
            require(frame.ok() && frame.value->payload == message_hub::Bytes{42}, "Blocker order lost");
        }
        std::size_t received_bytes = 0;
        for (;;)
        {
            auto frame = (*consumer.value)->receive(*handle.value, 3000);
            require(frame.ok(), "Large terminal frame missing");
            const auto j = nlohmann::json::parse(frame.value->payload);
            require(j.at("terminalId") == "term-large", "Large terminal identity mismatch");
            if (j.at("kind") == "completed")
                break;
            auto decoded = decode(j.at("bytesBase64").get<std::string>());
            require(decoded.find_first_not_of('q') == std::string::npos, "Corrupt large terminal output");
            received_bytes += decoded.size();
        }
        publishing.join();
        if (publish_error)
            std::rethrow_exception(publish_error);
        require(received_bytes == total_bytes, "Large terminal output lost");
        await([&] { producer.check(); return producer.stats().pending_frames == 0; },
              "Large terminal did not drain");
        require(!producer.stats().congested, "Producer did not recover from full RAM budget");
        std::cout << "PASS RAM backpressure: " << received_bytes << " bytes, peak charged="
                  << producer.stats().peak_bytes << "\n";
        producer.close();
        std::cout << "PASS repeated Native Hub overload and recovery\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << e.what() << "\n";
        return 1;
    }
}
