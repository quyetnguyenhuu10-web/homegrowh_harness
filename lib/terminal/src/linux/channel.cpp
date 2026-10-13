#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "../channel.h"
#include "../error.h"

#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <string>
#include <system_error>

#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

namespace terminal
{
    namespace
    {
        [[noreturn]] void os_error(const char* operation)
        {
            throw std::system_error(errno, std::generic_category(), operation);
        }
        sockaddr_un address(const std::string& name, socklen_t& length)
        {
            if (name.empty() || name.size() + 1 > sizeof(sockaddr_un::sun_path)
                || name.find('\0') != std::string::npos)
                throw std::invalid_argument("invalid terminal IPC endpoint");
            sockaddr_un result{};
            result.sun_family = AF_UNIX;
            // Linux abstract namespace: does not require /tmp ACL or a
            // writable directory inside Landlock; not a network listener.
            result.sun_path[0] = '\0';
            std::memcpy(result.sun_path + 1, name.data(), name.size());
            length = static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + 1 + name.size());
            return result;
        }
        void exact_read(int fd, char* data, std::size_t size)
        {
            while (size)
            {
                const ssize_t count = ::read(fd, data, size);
                if (count < 0 && errno == EINTR) continue;
                if (count < 0) os_error("read(terminal IPC)");
                if (count == 0) throw std::runtime_error("terminal IPC closed before complete frame");
                data += count; size -= static_cast<std::size_t>(count);
            }
        }
        void exact_write(int fd, const char* data, std::size_t size)
        {
            while (size)
            {
                const ssize_t count = ::send(fd, data, size, MSG_NOSIGNAL);
                if (count < 0 && errno == EINTR) continue;
                if (count < 0) os_error("send(terminal IPC)");
                if (count == 0) throw std::runtime_error("terminal IPC write returned zero bytes");
                data += count; size -= static_cast<std::size_t>(count);
            }
        }
    }

    struct channel::resource
    {
        int fd = -1;
        bool listener = false;
        channel_scope scope = channel_scope::appcontainer;
        resource(int value, bool serving, channel_scope selected = channel_scope::appcontainer) : fd(value), listener(serving), scope(selected) {}
        ~resource() { if (fd >= 0) ::close(fd); }
    };
    channel::channel() noexcept = default;
    channel::channel(std::unique_ptr<resource>&& handle) noexcept : resource_(std::move(handle)) {}
    channel::~channel() = default;
    channel::channel(channel&&) noexcept = default;
    channel& channel::operator=(channel&&) noexcept = default;

    channel channel::listen(const std::string& name, channel_scope scope)
    {
        socklen_t length = 0;
        const auto addr = address(name, length);
        const int fd = ::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (fd < 0) os_error("socket(terminal listener)");
        channel listener(std::make_unique<resource>(fd, true, scope));
        if (::bind(fd, reinterpret_cast<const sockaddr*>(&addr), length) != 0)
            os_error("bind(terminal listener)");
        if (::listen(fd, 8) != 0) os_error("listen(terminal listener)");
        return listener;
    }
    channel channel::connect(const std::string& name, std::uint64_t owner_pid, channel_scope scope)
    {
        socklen_t length = 0;
        const auto addr = address(name, length);
        const int fd = ::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (fd < 0) os_error("socket(terminal client)");
        channel client(std::make_unique<resource>(fd, false));
        if (::connect(fd, reinterpret_cast<const sockaddr*>(&addr), length) != 0)
            os_error("connect(terminal client)");
        if (scope == channel_scope::current_user) {
            ucred peer{}; socklen_t length = sizeof(peer);
            if (::getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) != 0) os_error("getsockopt(terminal peer)");
            if (peer.uid != ::getuid() || static_cast<std::uint64_t>(peer.pid) != owner_pid)
                throw ErrorException(Error{"terminal", "connect", "identity_error", "Terminal peer identity does not match",
                    {{{"uid", peer.uid}, {"pid", peer.pid}, {"expected_pid", owner_pid}}}, {}});
        }
        return client;
    }
    channel channel::accept()
    {
        if (!resource_ || !resource_->listener) throw std::logic_error("terminal channel is not a listener");
        int fd;
        do { fd = ::accept4(resource_->fd, nullptr, nullptr, SOCK_CLOEXEC); }
        while (fd < 0 && errno == EINTR);
        if (fd < 0) os_error("accept4(terminal)");
        channel client(std::make_unique<resource>(fd, false));
        if (resource_->scope == channel_scope::current_user) {
            ucred peer{}; socklen_t length = sizeof(peer);
            if (::getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) != 0) os_error("getsockopt(terminal client)");
            if (peer.uid != ::getuid()) throw ErrorException(Error{"terminal", "accept", "identity_error",
                "Terminal client must have the service owner's UID", {{{"uid", peer.uid}, {"owner_uid", ::getuid()}}}, {}});
        }
        return client;
    }
    nlohmann::json channel::receive()
    {
        if (!resource_) throw std::logic_error("terminal channel is closed");
        std::uint8_t header[4]{};
        exact_read(resource_->fd, reinterpret_cast<char*>(header), 4);
        const std::uint32_t count = std::uint32_t(header[0]) | std::uint32_t(header[1]) << 8
            | std::uint32_t(header[2]) << 16 | std::uint32_t(header[3]) << 24;
        if (count > 1024 * 1024) throw std::runtime_error("terminal IPC frame exceeds 1 MiB");
        std::string data(count, '\0');
        exact_read(resource_->fd, data.data(), data.size());
        return nlohmann::json::parse(data);
    }
    void channel::send(const nlohmann::json& message)
    {
        if (!resource_) throw std::logic_error("terminal channel is closed");
        const std::string data = message.dump();
        if (data.size() > 1024 * 1024) throw std::invalid_argument("terminal IPC frame exceeds 1 MiB");
        const std::uint32_t n = static_cast<std::uint32_t>(data.size());
        const char header[4]{char(n), char(n >> 8), char(n >> 16), char(n >> 24)};
        exact_write(resource_->fd, header, 4);
        exact_write(resource_->fd, data.data(), data.size());
    }
}
