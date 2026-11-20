#include "service_paths.h"

#include "../error.shared_leaf.h"
#include <Windows.h>
#include <utility>

namespace terminal::detail
{
    namespace
    {
        bool inside(const std::filesystem::path& root, const std::filesystem::path& file)
        {
            const auto a = root.wstring(), b = file.wstring();
            if (b.size() < a.size() || CompareStringOrdinal(a.data(), static_cast<int>(a.size()),
                b.data(), static_cast<int>(a.size()), TRUE) != CSTR_EQUAL) return false;
            return b.size() == a.size() || b[a.size()] == L'\\' || b[a.size()] == L'/';
        }
    }
    trusted_service_paths resolve_trusted_service_paths(const service_launch& launch_config)
    {
        auto executable = std::filesystem::canonical(launch_config.executable);
        auto workspace = std::filesystem::canonical(launch_config.workspace);
        if (inside(workspace, executable))
            throw ErrorException(Error{"terminal", "launch_service", "validation_error",
                "Trusted service executable must be immutable and outside the workspace",
                {{{"path", executable.string()}}}, {}});
        return {std::move(executable), std::move(workspace)};
    }
}
