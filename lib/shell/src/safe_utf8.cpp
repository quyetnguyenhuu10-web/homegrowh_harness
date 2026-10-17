#include "safe_utf8.h"
namespace shell::detail {
        std::string safe_utf8(std::string_view input)
        {
            std::string result;
            result.reserve(input.size());
            for (std::size_t i = 0; i < input.size();)
            {
                const auto lead = static_cast<unsigned char>(input[i]);
                const std::size_t count = lead < 0x80 ? 1
                    : (lead >= 0xc2 && lead <= 0xdf) ? 2
                    : (lead >= 0xe0 && lead <= 0xef) ? 3
                    : (lead >= 0xf0 && lead <= 0xf4) ? 4 : 0;
                bool valid = count > 0 && i + count <= input.size();
                if (valid)
                {
                    for (std::size_t j = 1; j < count; ++j)
                        valid = valid && ((static_cast<unsigned char>(input[i + j]) & 0xc0) == 0x80);
                    if (valid && count > 1)
                    {
                        const auto second = static_cast<unsigned char>(input[i + 1]);
                        if ((lead == 0xe0 && second < 0xa0) || (lead == 0xed && second >= 0xa0)
                            || (lead == 0xf0 && second < 0x90) || (lead == 0xf4 && second >= 0x90))
                            valid = false;
                    }
                }
                if (valid)
                {
                    result.append(input.substr(i, count));
                    i += count;
                }
                else
                {
                    result += "\xef\xbf\xbd";
                    ++i;
                }
            }
            return result;
        }

}
