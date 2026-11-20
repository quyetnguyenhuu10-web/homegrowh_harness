#pragma once

#include <fsystem>

namespace fsystem::windows
{
EditResults edit_file(const EditRequests& requests);
EditResult edit_file(const std::filesystem::path& path, const std::string& old_data,
                     const std::string& new_data);
} // namespace fsystem::windows
