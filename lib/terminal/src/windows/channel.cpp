#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "../channel.h"
#include "../error.h"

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

namespace terminal
{
    namespace
    {
        [[noreturn]] void os_error(const char* operation)
        {
            throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), operation);
        }
        std::wstring to_wide(const std::string& text)
        {
            if (text.empty() || text.size() > INT_MAX) throw std::invalid_argument("invalid terminal endpoint");
            const int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
                static_cast<int>(text.size()), nullptr, 0);
            if (n <= 0) os_error("MultiByteToWideChar(terminal endpoint)");
            std::wstring result(n, L'\0');
            if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
                static_cast<int>(text.size()), result.data(), n)) os_error("MultiByteToWideChar(terminal endpoint)");
            return result;
        }
        std::wstring appcontainer_pipe_name(const std::string& name, std::uint64_t owner_pid)
        {
            if (owner_pid > (std::numeric_limits<DWORD>::max)())
                throw std::invalid_argument("terminal process id exceeds Win32 range");
            const DWORD pid = static_cast<DWORD>(owner_pid);
            HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            if (!process) os_error("OpenProcess(terminal owner)");
            const std::unique_ptr<void, decltype(&CloseHandle)> process_owner(process, &CloseHandle);
            HANDLE token = nullptr;
            if (!OpenProcessToken(process, TOKEN_QUERY, &token)) os_error("OpenProcessToken(terminal owner)");
            const std::unique_ptr<void, decltype(&CloseHandle)> token_owner(token, &CloseHandle);

            DWORD session_id = 0;
            if (!ProcessIdToSessionId(pid, &session_id)) os_error("ProcessIdToSessionId(terminal owner)");
            DWORD used = 0;
            if (GetTokenInformation(token, TokenAppContainerSid, nullptr, 0, &used)
                || GetLastError() != ERROR_INSUFFICIENT_BUFFER || used < sizeof(TOKEN_APPCONTAINER_INFORMATION))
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
            return L"\\\\.\\pipe\\Sessions\\" + std::to_wstring(session_id)
                + L"\\AppContainerNamedObjects\\" + sid_buffer + L"\\" + to_wide(name);
        }
        HANDLE owner_pipe(const std::wstring& path, bool first)
        {
            HANDLE token = nullptr;
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token))
                throw ErrorException(detail::native_error("OpenProcessToken(terminal service)", GetLastError()));
            const std::unique_ptr<void, decltype(&CloseHandle)> token_owner(token, &CloseHandle);
            DWORD bytes = 0;
            if (GetTokenInformation(token, TokenUser, nullptr, 0, &bytes) || GetLastError() != ERROR_INSUFFICIENT_BUFFER)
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
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr))
                throw ErrorException(detail::native_error("ConvertStringSecurityDescriptorToSecurityDescriptorW(service)", GetLastError()));
            const std::unique_ptr<void, decltype(&LocalFree)> owned_descriptor(descriptor, &LocalFree);
            SECURITY_ATTRIBUTES security{sizeof(security), descriptor, FALSE};
            const auto pipe = CreateNamedPipeW(path.c_str(), PIPE_ACCESS_DUPLEX | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, &security);
            if (pipe == INVALID_HANDLE_VALUE) throw ErrorException(detail::native_error("CreateNamedPipeW(owner service)", GetLastError()));
            return pipe;
        }
        void exact_read(HANDLE handle, char* data, std::size_t size)
        {
            while (size)
            {
                DWORD count = 0;
                if (!ReadFile(handle, data, static_cast<DWORD>((std::min)(size, std::size_t(65536))), &count, nullptr))
                    os_error("ReadFile(terminal IPC)");
                if (count == 0) throw std::runtime_error("terminal IPC closed before complete frame");
                data += count; size -= count;
            }
        }
        void exact_write(HANDLE handle, const char* data, std::size_t size)
        {
            while (size)
            {
                DWORD count = 0;
                if (!WriteFile(handle, data, static_cast<DWORD>((std::min)(size, std::size_t(65536))), &count, nullptr))
                    os_error("WriteFile(terminal IPC)");
                if (count == 0) throw std::runtime_error("terminal IPC write returned zero bytes");
                data += count; size -= count;
            }
        }
    }

    struct channel::resource
    {
        HANDLE handle = INVALID_HANDLE_VALUE;
        bool listener = false;
        std::wstring endpoint;
        channel_scope scope = channel_scope::appcontainer;
        explicit resource(HANDLE value, bool is_listener, std::wstring path = {}, channel_scope selected = channel_scope::appcontainer)
            : handle(value), listener(is_listener), endpoint(std::move(path)), scope(selected) {}
        ~resource() { if (handle != INVALID_HANDLE_VALUE) CloseHandle(handle); }
    };
    channel::channel() noexcept = default;
    channel::channel(std::unique_ptr<resource>&& handle) noexcept : resource_(std::move(handle)) {}
    channel::~channel() = default;
    channel::channel(channel&&) noexcept = default;
    channel& channel::operator=(channel&&) noexcept = default;

    channel channel::listen(const std::string& name, channel_scope scope)
    {
        const std::wstring path = (scope == channel_scope::current_user ? L"\\\\.\\pipe\\" : L"\\\\.\\pipe\\LOCAL\\") + to_wide(name);
        if (scope == channel_scope::current_user) return channel(std::make_unique<resource>(owner_pipe(path, true), true, path, scope));
        HANDLE handle = CreateNamedPipeW(path.c_str(), PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, nullptr);
        if (handle == INVALID_HANDLE_VALUE) os_error("CreateNamedPipeW(terminal)");
        return channel(std::make_unique<resource>(handle, true, path));
    }
    channel channel::connect(const std::string& name, std::uint64_t owner_pid, channel_scope scope)
    {
        // LOCAL is a *private AppContainer namespace*. The caller is outside
        // that namespace; resolve its full OS path using the explicit worker
        // process identity. No namespace scanning, reconnect or retry.
        const std::wstring path = scope == channel_scope::current_user ? L"\\\\.\\pipe\\" + to_wide(name) : appcontainer_pipe_name(name, owner_pid);
        HANDLE handle = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE,
            0, nullptr, OPEN_EXISTING, 0, nullptr);
        if (handle == INVALID_HANDLE_VALUE) os_error("CreateFileW(terminal)");
        channel client(std::make_unique<resource>(handle, false));
        if (scope == channel_scope::current_user) {
            ULONG pid = 0;
            if (!GetNamedPipeServerProcessId(handle, &pid)) throw ErrorException(detail::native_error("GetNamedPipeServerProcessId", GetLastError()));
            if (pid != owner_pid) throw ErrorException(Error{"terminal", "connect", "identity_error",
                "Terminal service process does not match its identifier", {{{"expected_process_id", owner_pid}, {"actual_process_id", pid}}}, {}});
        }
        return client;
    }
    channel channel::accept()
    {
        if (!resource_ || !resource_->listener) throw std::logic_error("terminal channel is not a listener");
        if (!ConnectNamedPipe(resource_->handle, nullptr) && GetLastError() != ERROR_PIPE_CONNECTED)
            os_error("ConnectNamedPipe(terminal)");
        HANDLE value = resource_->handle;
        // Keep the next pipe instance available *before* completing this
        // response. Otherwise a subsequent tool call can race with the server
        // recreating its listener and receive ERROR_FILE_NOT_FOUND. No retry,
        // implicit timeout or pending-result policy is introduced.
        HANDLE next = resource_->scope == channel_scope::current_user ? owner_pipe(resource_->endpoint, false)
            : CreateNamedPipeW(resource_->endpoint.c_str(), PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, nullptr);
        if (next == INVALID_HANDLE_VALUE)
        {
            const DWORD failure = GetLastError();
            DisconnectNamedPipe(value);
            resource_->handle = INVALID_HANDLE_VALUE;
            CloseHandle(value);
            SetLastError(failure);
            os_error("CreateNamedPipeW(next terminal instance)");
        }
        resource_->handle = next;
        return channel(std::make_unique<resource>(value, false));
    }
    nlohmann::json channel::receive()
    {
        if (!resource_) throw std::logic_error("terminal channel is closed");
        std::array<std::uint8_t, 4> header{};
        exact_read(resource_->handle, reinterpret_cast<char*>(header.data()), header.size());
        const std::uint32_t size = std::uint32_t(header[0]) | (std::uint32_t(header[1]) << 8)
            | (std::uint32_t(header[2]) << 16) | (std::uint32_t(header[3]) << 24);
        if (size > 1024 * 1024) throw std::runtime_error("terminal IPC frame exceeds 1 MiB");
        std::string data(size, '\0');
        exact_read(resource_->handle, data.data(), data.size());
        return nlohmann::json::parse(data);
    }
    void channel::send(const nlohmann::json& message)
    {
        if (!resource_) throw std::logic_error("terminal channel is closed");
        const std::string data = message.dump();
        if (data.size() > 1024 * 1024) throw std::invalid_argument("terminal IPC frame exceeds 1 MiB");
        const std::uint32_t n = static_cast<std::uint32_t>(data.size());
        const std::array<char, 4> header{char(n), char(n >> 8), char(n >> 16), char(n >> 24)};
        exact_write(resource_->handle, header.data(), header.size());
        exact_write(resource_->handle, data.data(), data.size());
    }
}
