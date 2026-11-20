#include "contains_image.h"

#include <nlohmann/json.hpp>
#include <string>

namespace sessions_v2::model_text
{
bool contains_image(const nlohmann::json& content)
{
    if (!content.is_array())
        return false;
    for (const auto& part : content)
        if (part.is_object() && part.value("type", std::string{}) == "input_image")
            return true;
    return false;
}
} // namespace sessions_v2::model_text
