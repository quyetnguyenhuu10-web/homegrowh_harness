#include <fsystem>

#if defined(_WIN32)

#include "../../platform/windows/fsystem/watcher/windows_watcher.h"

#elif defined(__linux__)

#include "../../platform/linux/fsystem/watcher/linux_watcher.h"

#else

#error "Unsupported operating system"

#endif

namespace fsystem
{
WatcherResult watcher(const std::filesystem::path& path, int timeout_f)
{
#if defined(_WIN32)
    return windows::watcher_common::watcher_file(path, timeout_f, nullptr);
#elif defined(__linux__)
    return linux::watcher_common::watcher_file(path, timeout_f, nullptr);
#endif
}
} // namespace fsystem
