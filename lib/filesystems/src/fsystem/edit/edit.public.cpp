#include <fsystem>

#if defined(_WIN32)

#include "../../platform/windows/fsystem/edit/edit.windows.support_public.h"

namespace fsystem
{
EditResults edit(const EditRequests& requests) { return windows::edit_file(requests); }

EditResult edit(const std::filesystem::path& path, const std::string& old_data, const std::string& new_data)
{
    return windows::edit_file(path, old_data, new_data);
}
} // namespace fsystem

#elif defined(__linux__)

#include "../../platform/linux/fsystem/edit/edit.linux.support_public.h"

namespace fsystem
{
EditResults edit(const EditRequests& requests) { return linux::edit_file(requests); }

EditResult edit(const std::filesystem::path& path, const std::string& old_data, const std::string& new_data)
{
    return linux::edit_file(path, old_data, new_data);
}
} // namespace fsystem

#else

#error "Unsupported operating system"

#endif
