#pragma once
#include <Windows.h>
#include <job_object>
namespace job_object::detail { Result<HANDLE> create_job(); }
