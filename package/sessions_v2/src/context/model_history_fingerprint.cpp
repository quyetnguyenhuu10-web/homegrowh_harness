#include "model_history_fingerprint.h"

#include <array>
#include <Windows.h>
#include <bcrypt.h>
#include <cstdint>
#include <limits>
#include <stdexcept>

namespace sessions_v2::detail
{
std::string model_history_fingerprint(const nlohmann::json& messages, std::size_t count)
{
    if (!messages.is_array() || count > messages.size())
        throw std::invalid_argument("Invalid model history fingerprint prefix");
    nlohmann::json prefix = nlohmann::json::array();
    for (std::size_t i = 0; i < count; ++i)
        prefix.push_back(messages.at(i));
    const std::string serialized = prefix.dump();
    if (serialized.size() > (std::numeric_limits<ULONG>::max)())
        throw std::overflow_error("Model history fingerprint input too large");

    BCRYPT_ALG_HANDLE algorithm = nullptr;
    if (!BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0)))
        throw std::runtime_error("Cannot open native SHA-256 provider");
    struct Provider
    {
        BCRYPT_ALG_HANDLE handle;
        ~Provider()
        {
            if (handle)
                BCryptCloseAlgorithmProvider(handle, 0);
        }
    } provider{algorithm};
    std::array<UCHAR, 32> digest{};
    if (!BCRYPT_SUCCESS(BCryptHash(
            algorithm, nullptr, 0, reinterpret_cast<PUCHAR>(const_cast<char*>(serialized.data())),
            static_cast<ULONG>(serialized.size()), digest.data(), static_cast<ULONG>(digest.size()))))
        throw std::runtime_error("Cannot hash model-facing history");
    static constexpr char hex[] = "0123456789abcdef";
    std::string result;
    result.reserve(digest.size() * 2);
    for (const auto byte : digest)
    {
        result.push_back(hex[byte >> 4]);
        result.push_back(hex[byte & 15]);
    }
    return result;
}
} // namespace sessions_v2::detail
