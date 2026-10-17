#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <terminal>
#include "../error.shared_leaf.h"
#include "../terminal_identity.h"
#include "channel_frame.h"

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
        struct socket_owner
        {
            int fd = -1;
            explicit socket_owner(int value) noexcept : fd(value) {}
            socket_owner(const socket_owner&) = delete;
            socket_owner& operator=(const socket_owner&) = delete;
            ~socket_owner() { if (fd >= 0) ::close(fd); }
            int release() noexcept
            {
                const int value = fd;
                fd = -1;
                return value;
            }
        };
        int open_client_socket(const std::string& name, std::uint64_t owner_pid, channel_scope scope)
        {
            socklen_t length = 0;
            const auto addr = address(name, length);
            const int fd = ::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
            if (fd < 0) os_error("socket(terminal client)");
            socket_owner owner(fd);
            if (::connect(fd, reinterpret_cast<const sockaddr*>(&addr), length) != 0)
                os_error("connect(terminal client)");
            if (scope == channel_scope::current_user)
            {
                ucred peer{};
                socklen_t peer_length = sizeof(peer);
                if (::getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &peer_length) != 0)
                    os_error("getsockopt(terminal peer)");
                if (peer.uid != ::getuid() || static_cast<std::uint64_t>(peer.pid) != owner_pid)
                    throw ErrorException(Error{"terminal", "connect", "identity_error",
                        "Terminal peer identity does not match",
                        {{{"uid", peer.uid}, {"pid", peer.pid}, {"expected_pid", owner_pid}}}, {}});
            }
            return owner.release();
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
        return channel(std::make_unique<resource>(open_client_socket(name, owner_pid, scope), false));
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
        return detail::receive_frame(resource_->fd);
    }
    void channel::send(const nlohmann::json& message)
    {
        if (!resource_) throw std::logic_error("terminal channel is closed");
        detail::send_frame(resource_->fd, message);
    }
    nlohmann::json request(const std::string& terminal_id, const nlohmann::json& command)
    {
        const auto identity = detail::parse_terminal_id(terminal_id);
        const int fd = open_client_socket(identity.endpoint, identity.owner_pid, channel_scope::appcontainer);
        socket_owner owner(fd);
        detail::send_frame(fd, command);
        return detail::receive_frame(fd);
    }
}
