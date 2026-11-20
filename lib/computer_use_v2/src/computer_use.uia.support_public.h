#pragma once
#include <computer_use_v2>
namespace computer_use_v2::query_detail
{
Result<Inspection> list_elements(WindowHandle window, std::uint32_t max_depth, std::uint32_t max_elements);
}
