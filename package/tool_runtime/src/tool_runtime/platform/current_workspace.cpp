#include "current_workspace.h"
#include "path_text.shared_leaf.h"
#include "../error/error.shared_leaf.h"

namespace tool_runtime::detail
{
    Result<std::filesystem::path> current_workspace()
    {
        try
        {
            std::error_code code;
            auto path = std::filesystem::current_path(code);
            if (code)
                return Result<std::filesystem::path>::failure(make_system_error(
                    "current_workspace", "std::filesystem::current_path", code));
            const bool directory = std::filesystem::is_directory(path, code);
            if (code)
                return Result<std::filesystem::path>::failure(make_system_error(
                    "current_workspace", "std::filesystem::is_directory", code, {{"path", path_text(path)}}));
            if (!directory)
                return Result<std::filesystem::path>::failure(make_error(
                    "current_workspace", "validation_error", "Workspace is not a directory", {{"path", path_text(path)}}));
            return Result<std::filesystem::path>::success(path.lexically_normal());
        }
        catch (...)
        {
            return Result<std::filesystem::path>::failure(current_exception_error("current_workspace"));
        }
    }

}
