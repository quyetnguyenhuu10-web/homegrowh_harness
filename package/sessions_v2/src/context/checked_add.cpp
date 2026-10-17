#include "checked_add.h"

#include <limits>
#include <stdexcept>

namespace sessions_v2::detail
{
    std::uint64_t checked_add(std::uint64_t left, std::uint64_t right)
    {
        if (right > (std::numeric_limits<std::uint64_t>::max)() - left)
            throw std::overflow_error("sessions_v2 loop context usage overflow");
        return left + right;
    }
}
