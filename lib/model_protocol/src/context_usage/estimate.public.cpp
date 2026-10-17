#include <model_protocol>

#include "model_visible_context.h"
#include "serialized_estimate.h"

#include <nlohmann/json.hpp>
#include <cstdint>
#include <stdexcept>

namespace model_protocol::context_usage
{
    std::uint64_t estimate(const nlohmann::json& body)
    {
        if (body.is_array())
            return detail::serialized_estimate(body);
        if (!body.is_object())
            throw std::invalid_argument(
                "model_protocol estimate expects a message array or session object");
        return detail::serialized_estimate(detail::model_visible_context(body));
    }
}
