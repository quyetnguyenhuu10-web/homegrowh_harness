#include "is_typescript_tool.h"
#include <map>
#include <string>

namespace tool_runtime::detail
{
namespace {
        const std::map<std::string, bool>& tool_specs()
        {
            static const std::map<std::string, bool> specs{
                {"view_image", {true}},
                {"read", {true}},
                {"write", {true}},
                {"glob", {true}},
                {"grep", {true}},
                {"web", {true}},
                {"webfetch", {true}},
                {"todowrite", {true}},
            };
            return specs;
        }

}
    bool is_typescript_tool(std::string_view name)
    {
        return tool_specs().contains(std::string(name));
    }
}
