#include "new_loop_id.h"
#include <session_v2>

#include <array>
#include <system_error>
#ifdef _WIN32
#include <Windows.h>
#include <bcrypt.h>
#else
#include <sys/random.h>
#include <cerrno>
#endif

namespace sessions_v2::detail
{
std::string new_loop_id()
{
    std::array<unsigned char, 16> bytes{};
#ifdef _WIN32
    const auto code = BCryptGenRandom(nullptr, bytes.data(), static_cast<ULONG>(bytes.size()),
                                      BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    if (code < 0)
        throw ErrorException(Error{"sessions_v2",
                                   "new_loop_id",
                                   "native_error",
                                   "BCryptGenRandom failed",
                                   {{{"api", "BCryptGenRandom"}, {"code", code}, {"category", "ntstatus"}}},
                                   {}});
#else
    const auto count = getrandom(bytes.data(), bytes.size(), 0);
    if (count != static_cast<ssize_t>(bytes.size()))
    {
        const auto code = count < 0 ? errno : EIO;
        throw ErrorException(
            Error{"sessions_v2",
                  "new_loop_id",
                  "native_error",
                  std::system_category().message(code),
                  {{{"api", "getrandom"}, {"code", code}, {"category", "system"}, {"bytes_received", count}}},
                  {}});
    }
#endif
    constexpr char hex[] = "0123456789abcdef";
    std::string result = "loop_";
    result.reserve(37);
    for (const auto byte : bytes)
    {
        result.push_back(hex[byte >> 4]);
        result.push_back(hex[byte & 15]);
    }
    return result;
}
} // namespace sessions_v2::detail
