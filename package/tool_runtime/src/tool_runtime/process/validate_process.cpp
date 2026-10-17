#include "validate_process.h"
#include "../error/error.shared_leaf.h"
#include "../platform/path_text.shared_leaf.h"
#include <algorithm>
namespace tool_runtime::detail::process {
    std::optional<Error> validate_process(const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory)
    {
            for (const auto* path : {&executable, &working_directory})
            {
                const auto& native = path->native();
                if (std::find(native.begin(), native.end(), std::filesystem::path::value_type{}) != native.end())
                {
                    return make_error("start_process", "validation_error", "Process path contains a null character",
                        {{"path", path_text(*path)}});
                    
                }
            }
            for (std::size_t index = 0; index < arguments.size(); ++index)
            {
                if (arguments[index].find('\0') != std::string::npos)
                {
                    return make_error("start_process", "validation_error", "Process argument contains a null character",
                        {{"argument_index", index}, {"argument", text_payload(arguments[index])}});
                    
                }
            }
        return std::nullopt;
    }
}
