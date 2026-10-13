#pragma once
#include <string>
#include <string_view>
namespace sessions_v2::detail
{
    inline std::string terminal_base64(std::string_view bytes)
    {
        constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        std::string result;
        result.reserve((bytes.size() + 2) / 3 * 4);
        for (std::size_t i = 0; i < bytes.size(); i += 3) {
            const auto a = static_cast<unsigned char>(bytes[i]);
            const auto b = i + 1 < bytes.size() ? static_cast<unsigned char>(bytes[i + 1]) : 0;
            const auto c = i + 2 < bytes.size() ? static_cast<unsigned char>(bytes[i + 2]) : 0;
            result.push_back(alphabet[a >> 2]);
            result.push_back(alphabet[((a & 3) << 4) | (b >> 4)]);
            result.push_back(i + 1 < bytes.size() ? alphabet[((b & 15) << 2) | (c >> 6)] : '=');
            result.push_back(i + 2 < bytes.size() ? alphabet[c & 63] : '=');
        }
        return result;
    }
}
