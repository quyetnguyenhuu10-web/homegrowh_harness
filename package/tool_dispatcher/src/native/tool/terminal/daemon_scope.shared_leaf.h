#pragma once
#include <Windows.h>
#include <bcrypt.h>
#include <array>
#include <string>
#include <system_error>

// @shared-leaf-reason: Broker and resident independently compute the same
// stateless IPC identity before they can communicate. No workflow or authority.
// @shared-leaf-alternatives: A private helper would duplicate a wire invariant;
// Public orchestration cannot pass its result to a separately launched resident
// without losing the resident's independent route validation.
// Transport identity only, not an authority grant or a model argument.
namespace terminal_daemon_scope
{
inline std::string endpoint(const std::string& owner, const std::string& delta_endpoint,
                            const std::string& delta_address)
{
    const auto base = "hh-terminal-v2-" + owner;
    if (delta_endpoint.empty() && delta_address.empty()) return base;
    const auto input = delta_endpoint + '\0' + delta_address;
    std::array<unsigned char, 32> digest{};
    const auto status = BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0,
        reinterpret_cast<PUCHAR>(const_cast<char*>(input.data())),
        static_cast<ULONG>(input.size()), digest.data(), static_cast<ULONG>(digest.size()));
    if (!BCRYPT_SUCCESS(status))
        throw std::system_error(static_cast<int>(status), std::system_category(), "BCryptHash(terminal scope)");
    constexpr char digits[] = "0123456789abcdef";
    std::string suffix;
    for (const auto byte : digest)
    {
        suffix.push_back(digits[byte >> 4]);
        suffix.push_back(digits[byte & 15]);
    }
    return base + "-g-" + suffix;
}
}
