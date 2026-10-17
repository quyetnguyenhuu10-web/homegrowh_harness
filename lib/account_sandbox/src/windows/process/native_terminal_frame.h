#pragma once
#include <Windows.h>
#include <cstddef>
#include <cstdint>
#include <string>

namespace account_sandbox::detail
{
    void read_all(HANDLE, void*, std::size_t, const char* operation = "ReadFile(native launcher request)");
    void send_frame(HANDLE, const std::string&, std::uint32_t limit);
    std::string receive_frame(HANDLE, std::uint32_t limit);
}
