#include <computer_use_v2>

namespace computer_use_v2
{
    void to_json(nlohmann::json& json, const Error& error)
    {
        json = nlohmann::json{
            {"source", error.source},
            {"operation", error.operation},
            {"type", error.type},
            {"message", error.message},
            {"data", error.data},
            {"causes", error.causes},
        };
    }
}
