#pragma once
#include <computer_use_v2>
namespace computer_use_v2::query_detail
{
Result<std::vector<Window>> scan_windows(bool visible_only);
Result<WindowInfo> get_window(WindowHandle window);
} // namespace computer_use_v2::query_detail
