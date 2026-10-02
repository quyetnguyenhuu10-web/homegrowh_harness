#include "tool_stream_parser.h"
#include <error/error.h>

namespace sessions::detail
{
    namespace
    {
        template<class T>
        T require(provider::Result<T>&& result)
        {
            if (result.error) throw ErrorException(convert_error<Error>(std::move(*result.error)));
            return std::move(*result.value);
        }
    }
    ToolStreamParser::ToolStreamParser(provider::Provider selected)
        : stream_(require(provider::ToolCallStream::create(selected))) {}
    void ToolStreamParser::append(std::string_view event)
    {
        auto result = stream_.append(event);
        if (result.error) throw ErrorException(convert_error<Error>(std::move(*result.error)));
    }
    nlohmann::json ToolStreamParser::snapshot(bool final) { return require(stream_.snapshot(final)); }
    nlohmann::json ToolStreamParser::finish() { return require(stream_.finish()); }
}
