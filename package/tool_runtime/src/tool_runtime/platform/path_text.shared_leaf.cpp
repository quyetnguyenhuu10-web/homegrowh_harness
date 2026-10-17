#include "path_text.shared_leaf.h"

namespace tool_runtime::detail
{
    std::string path_text(const std::filesystem::path& path)
    {
        const std::u8string text = path.u8string();
        return {reinterpret_cast<const char*>(text.data()), text.size()};
    }

}
