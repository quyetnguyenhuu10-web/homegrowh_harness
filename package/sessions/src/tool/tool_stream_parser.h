#pragma once
#include <provider>
#include <string_view>
namespace sessions::detail
{
    class ToolStreamParser final
    {
    public:
        explicit ToolStreamParser(provider::Provider selected);
        void append(std::string_view event);
        nlohmann::json finish();
        nlohmann::json snapshot(bool final = false);
    private:
        provider::ToolCallStream stream_;
    };
}
