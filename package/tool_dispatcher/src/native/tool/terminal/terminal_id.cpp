#include "terminal_id.h"

#include <native/error.shared_leaf.h>
#include <Windows.h>
#include <bcrypt.h>
#include <array>
#include <system_error>

namespace tool_dispatcher::native
{
std::string create_terminal_id()
{
    std::array<unsigned char, 16> bytes{};
    const auto code = BCryptGenRandom(nullptr, bytes.data(), static_cast<ULONG>(bytes.size()),
                                      BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    if (code < 0)
        throw ErrorException(Error{"tool_dispatcher",
                                   "BCryptGenRandom",
                                   "native_error",
                                   std::system_category().message(code),
                                   {{{"api", "BCryptGenRandom"}, {"code", code}, {"category", "ntstatus"}}},
                                   {}});
    constexpr char digits[] = "0123456789abcdef";
    std::string id = "term-";
    for (const auto byte : bytes)
    {
        id.push_back(digits[byte >> 4]);
        id.push_back(digits[byte & 15]);
    }
    return id;
}
} // namespace tool_dispatcher::native
