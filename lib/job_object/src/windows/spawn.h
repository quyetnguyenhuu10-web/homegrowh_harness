#pragma once
#include <Windows.h>
#include <job_object>
#include <string>
#include <vector>
namespace job_object::detail {
Result<PROCESS_INFORMATION> spawn(const std::vector<std::wstring>& argv);
}
