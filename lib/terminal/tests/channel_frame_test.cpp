#if defined(_WIN32)
#include "windows/channel_frame.h"
#include <Windows.h>
#else
#include "linux/channel_frame.h"
#include <sys/socket.h>
#include <unistd.h>
#endif

#include <nlohmann/json.hpp>

#include <cstddef>
#include <cstdint>
#include <exception>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>

namespace
{
    constexpr std::size_t max_frame_bytes = 16 * 1024 * 1024;

    void require(bool condition, const char* reason)
    {
        if (!condition) throw std::runtime_error(reason);
    }

    struct Channel
    {
#if defined(_WIN32)
        HANDLE reader = INVALID_HANDLE_VALUE;
        HANDLE writer = INVALID_HANDLE_VALUE;
        Channel()
        {
            if (!CreatePipe(&reader, &writer, nullptr, 0))
                throw std::runtime_error("CreatePipe failed");
        }
        ~Channel()
        {
            if (reader != INVALID_HANDLE_VALUE) CloseHandle(reader);
            if (writer != INVALID_HANDLE_VALUE) CloseHandle(writer);
        }
#else
        int reader = -1;
        int writer = -1;
        Channel()
        {
            int sockets[2]{};
            if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) != 0)
                throw std::runtime_error("socketpair failed");
            reader = sockets[0];
            writer = sockets[1];
        }
        ~Channel()
        {
            if (reader >= 0) close(reader);
            if (writer >= 0) close(writer);
        }
#endif
        Channel(const Channel&) = delete;
        Channel& operator=(const Channel&) = delete;
    };

    void test_roundtrip(std::size_t body_bytes)
    {
        Channel channel;
        const std::size_t overhead = nlohmann::json{{"payload", ""}}.dump().size();
        const std::string payload(body_bytes - overhead, 'z');
        const nlohmann::json sent = {{"payload", payload}};
        require(sent.dump().size() == body_bytes, "unexpected JSON frame size");

        std::exception_ptr send_failure;
        std::jthread sender([&]
        {
            try { terminal::detail::send_frame(channel.writer, sent); }
            catch (...) { send_failure = std::current_exception(); }
        });
        const auto received = terminal::detail::receive_frame(channel.reader);
        sender.join();
        if (send_failure) std::rethrow_exception(send_failure);
        require(received == sent, "terminal IPC frame was corrupted");
    }

    void test_reject_oversized_send()
    {
        Channel channel;
        bool rejected = false;
        try { terminal::detail::send_frame(channel.writer,
            {{"payload", std::string(max_frame_bytes, 'x')}}); }
        catch (const std::invalid_argument& error)
        {
            rejected = std::string(error.what()).find("16 MiB") != std::string::npos;
        }
        require(rejected, "oversized outgoing frame was not rejected");
    }

    void test_reject_oversized_receive()
    {
        Channel channel;
        const std::uint32_t size = static_cast<std::uint32_t>(max_frame_bytes + 1);
        const unsigned char header[4]{
            static_cast<unsigned char>(size), static_cast<unsigned char>(size >> 8),
            static_cast<unsigned char>(size >> 16), static_cast<unsigned char>(size >> 24)};
#if defined(_WIN32)
        DWORD written = 0;
        require(WriteFile(channel.writer, header, 4, &written, nullptr) && written == 4,
            "writing oversized frame header failed");
#else
        require(send(channel.writer, header, 4, 0) == 4, "writing oversized frame header failed");
#endif
        bool rejected = false;
        try { (void)terminal::detail::receive_frame(channel.reader); }
        catch (const std::runtime_error& error)
        {
            rejected = std::string(error.what()).find("16 MiB") != std::string::npos;
        }
        require(rejected, "oversized incoming frame was not rejected before reading body");
    }
}

int main()
{
    try
    {
        test_roundtrip(2 * 1024 * 1024); // Previously rejected at 1 MiB.
        test_roundtrip(max_frame_bytes); // Exact limit is allowed.
        test_reject_oversized_send();
        test_reject_oversized_receive();
        std::cout << "terminal IPC 16 MiB framing PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "terminal_channel_frame_test: " << error.what() << '\n';
        return 1;
    }
}
