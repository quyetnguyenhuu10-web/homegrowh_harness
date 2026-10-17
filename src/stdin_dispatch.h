#pragma once

#include <string>
#include <string_view>
#include <vector>

namespace homegrowth
{
    // Read exactly one JSON line from the Windows stdin handle. Everything
    // after the first newline remains available to the selected module.
    // No stdin buffering is shared with the module's C/C++ runtime.
    struct StdinDispatch
    {
        std::vector<std::wstring> arguments;
        std::vector<wchar_t*> pointers;
    };

    StdinDispatch read_stdin_dispatch(std::wstring_view fixed_module = {});

    class stdin_dispatch final
    {
        StdinDispatch data_;
    public:
        // Dispatch both module and arguments from the first stdin JSON line.
        stdin_dispatch();
        // Keep the module selected by argv, read only its arguments on stdin.
        explicit stdin_dispatch(std::wstring_view module);
        int argc() const noexcept;
        wchar_t** argv() noexcept;
    };
}
