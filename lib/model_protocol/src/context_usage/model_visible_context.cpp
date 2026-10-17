#include "model_visible_context.h"

#include <nlohmann/json.hpp>
#include <stdexcept>

namespace model_protocol::context_usage::detail
{
    nlohmann::json model_visible_context(const nlohmann::json& body)
    {
        nlohmann::json context = nlohmann::json::object();
        const auto messages = body.find("messages");
        if (messages != body.end())
        {
            if (!messages->is_array())
                throw std::invalid_argument("session messages must be an array");
            context["messages"] = *messages;
        }
        const auto tools = body.find("tools");
        if (tools != body.end())
        {
            if (!tools->is_array())
                throw std::invalid_argument("session tools must be an array");
            context["tools"] = *tools;
        }
        return context;
    }
}
