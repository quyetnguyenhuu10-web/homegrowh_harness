#include "wipe.shared_leaf.h"

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#endif

namespace secrets::detail
{
void secure_zero(void* memory, std::size_t bytes) noexcept
{
    if (memory == nullptr || bytes == 0)
        return;
#if defined(_WIN32)
    SecureZeroMemory(memory, bytes);
#else
    volatile unsigned char* current = static_cast<volatile unsigned char*>(memory);
    while (bytes-- != 0)
        *current++ = 0;
#endif
}

void wipe_string(std::string& value) noexcept
{
    if (!value.empty())
        secure_zero(value.data(), value.size());
    std::string empty;
    value.swap(empty);
}
} // namespace secrets::detail
