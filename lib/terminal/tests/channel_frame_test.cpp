#include "channel_frame.h"
#if defined(_WIN32)
#include <Windows.h>
#else
#include <sys/socket.h>
#include <unistd.h>
#endif

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <iostream>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>

namespace
{
constexpr std::size_t max_frame_bytes = 16 * 1024 * 1024;
constexpr std::uint32_t continuation_flag = 0x80000000u;

void require(bool condition, const char* reason)
{
    if (!condition)
        throw std::runtime_error(reason);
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
        if (reader != INVALID_HANDLE_VALUE)
            CloseHandle(reader);
        if (writer != INVALID_HANDLE_VALUE)
            CloseHandle(writer);
    }
    void close_writer()
    {
        if (writer != INVALID_HANDLE_VALUE)
        {
            CloseHandle(writer);
            writer = INVALID_HANDLE_VALUE;
        }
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
        if (reader >= 0)
            close(reader);
        if (writer >= 0)
            close(writer);
    }
    void close_writer()
    {
        if (writer >= 0)
        {
            close(writer);
            writer = -1;
        }
    }
#endif
    Channel(const Channel&) = delete;
    Channel& operator=(const Channel&) = delete;
};

void write_bytes(Channel& channel, const char* bytes, std::size_t size)
{
    while (size)
    {
#if defined(_WIN32)
        DWORD written = 0;
        if (!WriteFile(channel.writer, bytes, static_cast<DWORD>((std::min)(size, std::size_t(65536))),
                       &written, nullptr))
            throw std::runtime_error("writing raw frame failed");
#else
        const ssize_t written = send(channel.writer, bytes, (std::min)(size, std::size_t(65536)), 0);
        if (written < 0 && errno == EINTR)
            continue;
        if (written < 0)
            throw std::runtime_error("writing raw frame failed");
#endif
        if (!written)
            throw std::runtime_error("writing raw frame made no progress");
        bytes += written;
        size -= static_cast<std::size_t>(written);
    }
}

void write_header(Channel& channel, std::uint32_t encoded)
{
    const char header[4]{char(encoded), char(encoded >> 8), char(encoded >> 16), char(encoded >> 24)};
    write_bytes(channel, header, sizeof(header));
}

bool is_incomplete_frame(const std::exception& error)
{
#if defined(_WIN32)
    // Windows reports a closed pipe via the original GetLastError() code.
    if (const auto* system = dynamic_cast<const std::system_error*>(&error))
        return system->code().value() == ERROR_BROKEN_PIPE ||
               system->code().value() == ERROR_PIPE_NOT_CONNECTED;
#endif
    return std::string(error.what()).find("closed before complete frame") != std::string::npos;
}

void test_roundtrip(std::size_t body_bytes)
{
    Channel channel;
    const std::size_t overhead = nlohmann::json{{"payload", ""}}.dump().size();
    const std::string payload(body_bytes - overhead, 'z');
    const nlohmann::json sent = {{"payload", payload}};
    require(sent.dump().size() == body_bytes, "unexpected JSON frame size");

    std::exception_ptr send_failure;
    std::jthread sender(
        [&]
        {
            try
            {
                terminal::detail::send_frame(channel.writer, sent);
            }
            catch (...)
            {
                send_failure = std::current_exception();
            }
        });
    const auto received = terminal::detail::receive_frame(channel.reader);
    sender.join();
    if (send_failure)
        std::rethrow_exception(send_failure);
    require(received == sent, "terminal IPC frame was corrupted");
}

void test_multiple_messages()
{
    Channel channel;
    const nlohmann::json first = {{"payload", std::string(max_frame_bytes, 'x')}};
    const nlohmann::json second = {{"status", "after multipart"}};
    std::exception_ptr send_failure;
    std::jthread sender(
        [&]
        {
            try
            {
                terminal::detail::send_frame(channel.writer, first);
                terminal::detail::send_frame(channel.writer, second);
            }
            catch (...)
            {
                send_failure = std::current_exception();
            }
        });
    const auto one = terminal::detail::receive_frame(channel.reader);
    const auto two = terminal::detail::receive_frame(channel.reader);
    sender.join();
    if (send_failure)
        std::rethrow_exception(send_failure);
    require(one == first && two == second, "multipart frame swallowed the following message");
}

void test_reject_oversized_receive()
{
    Channel channel;
    const std::uint32_t size = static_cast<std::uint32_t>(max_frame_bytes + 1);
    write_header(channel, size);
    bool rejected = false;
    try
    {
        (void)terminal::detail::receive_frame(channel.reader);
    }
    catch (const std::runtime_error& error)
    {
        rejected = std::string(error.what()).find("16 MiB") != std::string::npos;
    }
    require(rejected, "oversized incoming frame was not rejected before reading body");
}

void test_reject_invalid_continuation()
{
    Channel channel;
    write_header(channel, continuation_flag | 7u);
    bool rejected = false;
    try
    {
        (void)terminal::detail::receive_frame(channel.reader);
    }
    catch (const std::runtime_error& error)
    {
        rejected = std::string(error.what()).find("invalid continuation") != std::string::npos;
    }
    require(rejected, "short continuation frame was not rejected before reading body");
}

void test_reject_truncated_continuation()
{
    Channel channel;
    std::exception_ptr send_failure;
    std::jthread sender(
        [&]
        {
            try
            {
                write_header(channel, continuation_flag | static_cast<std::uint32_t>(max_frame_bytes));
                const std::string body(max_frame_bytes, 'x');
                write_bytes(channel, body.data(), body.size());
            }
            catch (...)
            {
                send_failure = std::current_exception();
            }
            channel.close_writer();
        });
    bool rejected = false;
    try
    {
        (void)terminal::detail::receive_frame(channel.reader);
    }
    catch (const std::exception& error)
    {
        rejected = is_incomplete_frame(error);
    }
    sender.join();
    if (send_failure)
        std::rethrow_exception(send_failure);
    require(rejected, "missing final frame was not reported");
}

void test_reject_truncated_payload()
{
    Channel channel;
    write_header(channel, 4);
    write_bytes(channel, "x", 1);
    channel.close_writer();
    bool rejected = false;
    try
    {
        (void)terminal::detail::receive_frame(channel.reader);
    }
    catch (const std::exception& error)
    {
        rejected = is_incomplete_frame(error);
    }
    require(rejected, "short body was not reported");
}
} // namespace

int main()
{
    try
    {
        test_roundtrip(2 * 1024 * 1024);         // Previously rejected at 1 MiB.
        test_roundtrip(max_frame_bytes);         // Exact limit is allowed.
        test_roundtrip(max_frame_bytes + 1);     // Must cross the frame boundary.
        test_roundtrip(2 * max_frame_bytes + 1); // Three frames in one logical message.
        test_multiple_messages();
        test_reject_oversized_receive();
        test_reject_invalid_continuation();
        test_reject_truncated_continuation();
        test_reject_truncated_payload();
        std::cout << "terminal IPC 16 MiB per-frame multipart framing PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "terminal_channel_frame_test: " << error.what() << '\n';
        return 1;
    }
}
