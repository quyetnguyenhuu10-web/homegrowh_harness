#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "native_channel.h"
#include "error.shared_leaf.h"

#include <Windows.h>
#include <sddl.h>

#include <array>
#include <algorithm>
#include <climits>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <system_error>
#include <vector>

#include <utility>

namespace terminal::detail
{
namespace
{
[[noreturn]] void os_error(const char* operation)
{
    throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), operation);
}
std::wstring to_wide(const std::string& text)
{
    if (text.empty() || text.size() > INT_MAX)
        throw std::invalid_argument("invalid terminal endpoint");
    const int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
                                      static_cast<int>(text.size()), nullptr, 0);
    if (n <= 0)
        os_error("MultiByteToWideChar(terminal endpoint)");
    std::wstring result(n, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()),
                             result.data(), n))
        os_error("MultiByteToWideChar(terminal endpoint)");
    return result;
}
std::wstring appcontainer_pipe_name(const std::string& name, std::uint64_t owner_pid)
{
    if (owner_pid > (std::numeric_limits<DWORD>::max)())
        throw std::invalid_argument("terminal process id exceeds Win32 range");
    const DWORD pid = static_cast<DWORD>(owner_pid);
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process)
        os_error("OpenProcess(terminal owner)");
    const std::unique_ptr<void, decltype(&CloseHandle)> process_owner(process, &CloseHandle);
    HANDLE token = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token))
        os_error("OpenProcessToken(terminal owner)");
    const std::unique_ptr<void, decltype(&CloseHandle)> token_owner(token, &CloseHandle);

    DWORD session_id = 0;
    if (!ProcessIdToSessionId(pid, &session_id))
        os_error("ProcessIdToSessionId(terminal owner)");
    DWORD used = 0;
    if (GetTokenInformation(token, TokenAppContainerSid, nullptr, 0, &used) ||
        GetLastError() != ERROR_INSUFFICIENT_BUFFER || used < sizeof(TOKEN_APPCONTAINER_INFORMATION))
        os_error("GetTokenInformation(TokenAppContainerSid size)");
    std::vector<std::byte> buffer(used);
    if (!GetTokenInformation(token, TokenAppContainerSid, buffer.data(), used, &used))
        os_error("GetTokenInformation(TokenAppContainerSid value)");
    const auto* container = reinterpret_cast<const TOKEN_APPCONTAINER_INFORMATION*>(buffer.data());
    if (!container->TokenAppContainer)
        throw std::invalid_argument("terminal owner is not an AppContainer process");
    LPWSTR sid_buffer = nullptr;
    if (!ConvertSidToStringSidW(container->TokenAppContainer, &sid_buffer))
        os_error("ConvertSidToStringSidW(terminal owner)");
    const std::unique_ptr<void, decltype(&LocalFree)> sid_owner(sid_buffer, &LocalFree);
    return L"\\\\.\\pipe\\Sessions\\" + std::to_wstring(session_id) + L"\\AppContainerNamedObjects\\" +
           sid_buffer + L"\\" + to_wide(name);
}
HANDLE owner_pipe(const std::wstring& path, bool first)
{
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token))
        throw ErrorException(detail::native_error("OpenProcessToken(terminal service)", GetLastError()));
    const std::unique_ptr<void, decltype(&CloseHandle)> token_owner(token, &CloseHandle);
    DWORD bytes = 0;
    if (GetTokenInformation(token, TokenUser, nullptr, 0, &bytes) ||
        GetLastError() != ERROR_INSUFFICIENT_BUFFER)
        throw ErrorException(detail::native_error("GetTokenInformation(TokenUser size)", GetLastError()));
    std::vector<std::byte> data(bytes);
    if (!GetTokenInformation(token, TokenUser, data.data(), bytes, &bytes))
        throw ErrorException(detail::native_error("GetTokenInformation(TokenUser)", GetLastError()));
    LPWSTR sid = nullptr;
    if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid, &sid))
        throw ErrorException(detail::native_error("ConvertSidToStringSidW(service owner)", GetLastError()));
    const std::unique_ptr<void, decltype(&LocalFree)> owned_sid(sid, &LocalFree);
    const auto sddl = L"D:P(A;;GA;;;SY)(A;;GA;;;" + std::wstring(sid) + L")";
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor,
                                                              nullptr))
        throw ErrorException(detail::native_error(
            "ConvertStringSecurityDescriptorToSecurityDescriptorW(service)", GetLastError()));
    const std::unique_ptr<void, decltype(&LocalFree)> owned_descriptor(descriptor, &LocalFree);
    SECURITY_ATTRIBUTES security{sizeof(security), descriptor, FALSE};
    const auto pipe =
        CreateNamedPipeW(path.c_str(), PIPE_ACCESS_DUPLEX | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
                         PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                         PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, &security);
    if (pipe == INVALID_HANDLE_VALUE)
        throw ErrorException(detail::native_error("CreateNamedPipeW(owner service)", GetLastError()));
    return pipe;
}
HANDLE open_client_pipe(const std::string& name, std::uint64_t owner_pid, channel_scope scope)
{
    // The owner PID identifies the private AppContainer namespace.
    // Opening this pipe is one attempt; there is no retry/reconnect.
    const std::wstring path = scope == channel_scope::current_user ? L"\\\\.\\pipe\\" + to_wide(name)
                                                                   : appcontainer_pipe_name(name, owner_pid);
    HANDLE handle =
        CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (handle == INVALID_HANDLE_VALUE)
        os_error("CreateFileW(terminal)");
    std::unique_ptr<void, decltype(&CloseHandle)> guard(handle, &CloseHandle);
    if (scope == channel_scope::current_user)
    {
        ULONG pid = 0;
        if (!GetNamedPipeServerProcessId(handle, &pid))
            throw ErrorException(detail::native_error("GetNamedPipeServerProcessId", GetLastError()));
        if (pid != owner_pid)
            throw ErrorException(Error{"terminal",
                                       "connect",
                                       "identity_error",
                                       "Terminal service process does not match its identifier",
                                       {{{"expected_process_id", owner_pid}, {"actual_process_id", pid}}},
                                       {}});
    }
    return static_cast<HANDLE>(guard.release());
}
} // namespace
channel_handle native_channel::invalid_handle() noexcept { return INVALID_HANDLE_VALUE; }
native_channel::native_channel(channel_handle value, bool listener, std::wstring endpoint,
                               channel_scope scope) noexcept
    : handle_(value), listener_(listener), endpoint_(std::move(endpoint)), scope_(scope)
{
}
native_channel::native_channel(native_channel&& other) noexcept
    : handle_(std::exchange(other.handle_, invalid_handle())), listener_(other.listener_),
      endpoint_(std::move(other.endpoint_)), scope_(other.scope_)
{
}
native_channel& native_channel::operator=(native_channel&& other) noexcept
{
    if (this != &other)
    {
        close();
        handle_ = std::exchange(other.handle_, invalid_handle());
        listener_ = other.listener_;
        endpoint_ = std::move(other.endpoint_);
        scope_ = other.scope_;
    }
    return *this;
}
void native_channel::close() noexcept
{
    if (handle_ != INVALID_HANDLE_VALUE)
        CloseHandle(handle_);
    handle_ = invalid_handle();
}
native_channel::~native_channel() { close(); }

native_channel native_channel::listen(const std::string& name, channel_scope scope)
{
    const std::wstring path =
        (scope == channel_scope::current_user ? L"\\\\.\\pipe\\" : L"\\\\.\\pipe\\LOCAL\\") + to_wide(name);
    if (scope == channel_scope::current_user)
    {
        native_channel result(owner_pipe(path, true), true, {}, scope);
        result.endpoint_ = path;
        return result;
    }
    HANDLE handle =
        CreateNamedPipeW(path.c_str(), PIPE_ACCESS_DUPLEX, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                         PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, nullptr);
    if (handle == INVALID_HANDLE_VALUE)
        os_error("CreateNamedPipeW(terminal)");
    native_channel result(handle, true);
    result.endpoint_ = path;
    return result;
}
native_channel native_channel::connect(const std::string& name, std::uint64_t owner_pid, channel_scope scope)
{
    return native_channel(open_client_pipe(name, owner_pid, scope), false);
}
native_channel native_channel::accept()
{
    if (!listener_)
        throw std::logic_error("terminal channel is not a listener");
    if (!ConnectNamedPipe(handle_, nullptr) && GetLastError() != ERROR_PIPE_CONNECTED)
        os_error("ConnectNamedPipe(terminal)");
    HANDLE value = handle_;
    // Keep the next pipe instance available *before* completing this
    // response. Otherwise a subsequent tool call can race with the server
    // recreating its listener and receive ERROR_FILE_NOT_FOUND. No retry,
    // implicit timeout or pending-result policy is introduced.
    HANDLE next = scope_ == channel_scope::current_user
                      ? owner_pipe(endpoint_, false)
                      : CreateNamedPipeW(endpoint_.c_str(), PIPE_ACCESS_DUPLEX,
                                         PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                                         PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, nullptr);
    if (next == INVALID_HANDLE_VALUE)
    {
        const DWORD failure = GetLastError();
        DisconnectNamedPipe(value);
        handle_ = INVALID_HANDLE_VALUE;
        CloseHandle(value);
        SetLastError(failure);
        os_error("CreateNamedPipeW(next terminal instance)");
    }
    handle_ = next;
    return native_channel(value, false);
}

} // namespace terminal::detail

#elif defined(__linux__)
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "native_channel.h"
#include "error.shared_leaf.h"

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

#include <utility>

namespace terminal::detail
{
namespace
{
[[noreturn]] void os_error(const char* operation)
{
    throw std::system_error(errno, std::generic_category(), operation);
}
sockaddr_un address(const std::string& name, socklen_t& length)
{
    if (name.empty() || name.size() + 1 > sizeof(sockaddr_un::sun_path) ||
        name.find('\0') != std::string::npos)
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
    ~socket_owner()
    {
        if (fd >= 0)
            ::close(fd);
    }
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
    if (fd < 0)
        os_error("socket(terminal client)");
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
            throw ErrorException(Error{"terminal",
                                       "connect",
                                       "identity_error",
                                       "Terminal peer identity does not match",
                                       {{{"uid", peer.uid}, {"pid", peer.pid}, {"expected_pid", owner_pid}}},
                                       {}});
    }
    return owner.release();
}
} // namespace
channel_handle native_channel::invalid_handle() noexcept { return -1; }
native_channel::native_channel(channel_handle value, bool listener, std::wstring endpoint,
                               channel_scope scope) noexcept
    : handle_(value), listener_(listener), endpoint_(std::move(endpoint)), scope_(scope)
{
}
native_channel::native_channel(native_channel&& other) noexcept
    : handle_(std::exchange(other.handle_, invalid_handle())), listener_(other.listener_),
      endpoint_(std::move(other.endpoint_)), scope_(other.scope_)
{
}
native_channel& native_channel::operator=(native_channel&& other) noexcept
{
    if (this != &other)
    {
        close();
        handle_ = std::exchange(other.handle_, invalid_handle());
        listener_ = other.listener_;
        endpoint_ = std::move(other.endpoint_);
        scope_ = other.scope_;
    }
    return *this;
}
void native_channel::close() noexcept
{
    if (handle_ >= 0)
        ::close(handle_);
    handle_ = invalid_handle();
}
native_channel::~native_channel() { close(); }

native_channel native_channel::listen(const std::string& name, channel_scope scope)
{
    socklen_t length = 0;
    const auto addr = address(name, length);
    const int fd = ::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0)
        os_error("socket(terminal listener)");
    native_channel listener(fd, true, {}, scope);
    if (::bind(fd, reinterpret_cast<const sockaddr*>(&addr), length) != 0)
        os_error("bind(terminal listener)");
    if (::listen(fd, 8) != 0)
        os_error("listen(terminal listener)");
    return listener;
}
native_channel native_channel::connect(const std::string& name, std::uint64_t owner_pid, channel_scope scope)
{
    return native_channel(open_client_socket(name, owner_pid, scope), false);
}
native_channel native_channel::accept()
{
    if (!listener_)
        throw std::logic_error("terminal channel is not a listener");
    int fd;
    do
    {
        fd = ::accept4(handle_, nullptr, nullptr, SOCK_CLOEXEC);
    } while (fd < 0 && errno == EINTR);
    if (fd < 0)
        os_error("accept4(terminal)");
    native_channel client(fd, false);
    if (scope_ == channel_scope::current_user)
    {
        ucred peer{};
        socklen_t length = sizeof(peer);
        if (::getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) != 0)
            os_error("getsockopt(terminal client)");
        if (peer.uid != ::getuid())
            throw ErrorException(Error{"terminal",
                                       "accept",
                                       "identity_error",
                                       "Terminal client must have the service owner's UID",
                                       {{{"uid", peer.uid}, {"owner_uid", ::getuid()}}},
                                       {}});
    }
    return client;
}

} // namespace terminal::detail

#else
#error "Terminal supports Windows and Linux only"
#endif
