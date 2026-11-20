#include <terminal>
#include "native_channel.h"
#include "channel_frame.h"
#include <exception>
#include <iostream>
#include <optional>
#include <stdexcept>
#include <thread>
#if !defined(_WIN32)
#include <unistd.h>
#endif

namespace
{
void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
std::uint64_t pid()
{
#if defined(_WIN32)
    return GetCurrentProcessId();
#else
    return static_cast<std::uint64_t>(::getpid());
#endif
}
void public_server_native_client()
{
    const auto name = "hhterm-public-native-" + std::to_string(pid());
    auto listener = terminal::channel::listen(name, terminal::channel_scope::current_user);
    std::optional<terminal::detail::native_channel> client;
    client.emplace(
        terminal::detail::native_channel::connect(name, pid(), terminal::channel_scope::current_user));
    std::exception_ptr server_error;
    std::thread server(
        [&]
        {
            try
            {
                auto peer = listener.accept();
                const auto input = peer.receive();
                peer.send({{"received", input}, {"ok", true}});
            }
            catch (...)
            {
                server_error = std::current_exception();
            }
        });
    try
    {
        terminal::detail::send_frame(client->get(), {{"text", "public/native"}, {"number", 17}});
        const auto answer = terminal::detail::receive_frame(client->get());
        require(answer.at("ok") == true && answer.at("received").at("number") == 17,
                "Public server/native client changed framed payload");
    }
    catch (...)
    {
        client.reset();
        server.join();
        throw;
    }
    client.reset();
    server.join();
    if (server_error)
        std::rethrow_exception(server_error);
}
void native_server_public_client()
{
    const auto name = "hhterm-native-public-" + std::to_string(pid());
    auto listener = terminal::detail::native_channel::listen(name, terminal::channel_scope::current_user);
    std::optional<terminal::channel> client;
    client.emplace(terminal::channel::connect(name, pid(), terminal::channel_scope::current_user));
    std::exception_ptr server_error;
    std::thread server(
        [&]
        {
            try
            {
                auto peer = listener.accept();
                const auto input = terminal::detail::receive_frame(peer.get());
                terminal::detail::send_frame(peer.get(), {{"received", input}, {"ok", true}});
            }
            catch (...)
            {
                server_error = std::current_exception();
            }
        });
    try
    {
        client->send({{"text", "native/public"}, {"number", 23}});
        const auto answer = client->receive();
        require(answer.at("ok") == true && answer.at("received").at("number") == 23,
                "native server/Public client changed framed payload");
    }
    catch (...)
    {
        client.reset();
        server.join();
        throw;
    }
    client.reset();
    server.join();
    if (server_error)
        std::rethrow_exception(server_error);
}
} // namespace
int main()
{
    try
    {
        public_server_native_client();
        native_server_public_client();
        terminal::channel closed;
        bool rejected = false;
        try
        {
            (void)closed.receive();
        }
        catch (const std::logic_error&)
        {
            rejected = true;
        }
        require(rejected, "closed Public channel no longer rejects receive");
        std::cout << "Public/native channel bridge and framed ownership contract PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
