#pragma once
#include <Windows.h>
#include <array>
#include <string>

namespace account_sandbox::detail
{
    // Owns one child-side pipe HANDLE; its cleanup belongs to this leaf.
    class child_stdio_handle final
    {
        HANDLE value_ = nullptr;
    public:
        child_stdio_handle() noexcept = default;
        explicit child_stdio_handle(HANDLE value) noexcept;
        ~child_stdio_handle() noexcept;
        child_stdio_handle(const child_stdio_handle&) = delete;
        child_stdio_handle& operator=(const child_stdio_handle&) = delete;
        child_stdio_handle(child_stdio_handle&& other) noexcept;
        child_stdio_handle& operator=(child_stdio_handle&& other) noexcept;

        [[nodiscard]] HANDLE get() const noexcept { return value_; }
        [[nodiscard]] explicit operator bool() const noexcept
        { return value_ != nullptr && value_ != INVALID_HANDLE_VALUE; }
        void reset(HANDLE value = nullptr) noexcept;
    };

    struct child_stdio final
    {
        std::array<child_stdio_handle, 4> handles;
        explicit child_stdio(const std::array<std::wstring, 4>& names);
    };
}
