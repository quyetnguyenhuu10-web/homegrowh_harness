#pragma once

// @shared-leaf-reason: Native process argument assembly, resident Terminal
// daemon launch, and registry PowerShell command encoding all require the
// same strict UTF-8 -> UTF-16 Win32 error semantics.
// @shared-leaf-alternatives: Making the terminal leaf depend on the
// process-request leaf hides executable lifecycle ownership, while copying
// conversions risks differing Win32 error codes or malformed arguments.
#include <string>
#include <string_view>

namespace tool_dispatcher::native
{
std::wstring wide(std::string_view value);
}
