#pragma once
#include <terminal>
#include <string>
#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#endif

namespace terminal::detail
{
#if defined(_WIN32)
using channel_handle = HANDLE;
#else
using channel_handle = int;
#endif

// Owns one native endpoint. Framing and identifier parsing are independent
// leaves called by the Public channel API or worker, never by this leaf.
class native_channel final
{
  public:
    native_channel(const native_channel&) = delete;
    native_channel& operator=(const native_channel&) = delete;
    native_channel(native_channel&& other) noexcept;
    native_channel& operator=(native_channel&& other) noexcept;
    ~native_channel();
    static native_channel listen(const std::string& name, channel_scope scope = channel_scope::appcontainer);
    static native_channel connect(const std::string& name, std::uint64_t owner_pid, channel_scope scope);
    native_channel accept();
    [[nodiscard]] channel_handle get() const noexcept { return handle_; }

  private:
    static channel_handle invalid_handle() noexcept;
    native_channel(channel_handle value, bool listener, std::wstring endpoint = {},
                   channel_scope scope = channel_scope::appcontainer) noexcept;
    void close() noexcept;
    channel_handle handle_ = invalid_handle();
    bool listener_ = false;
    std::wstring endpoint_;
    channel_scope scope_ = channel_scope::appcontainer;
};
} // namespace terminal::detail
