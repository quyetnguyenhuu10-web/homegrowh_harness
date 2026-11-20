#pragma once

#include <string>
#include <string_view>
#include <vector>

namespace homegrowth
{
    // Public multicall entry contract. The implementation alone consumes the
    // Windows stdin handle; external role entrypoints read no buffered bytes.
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
        stdin_dispatch();
        explicit stdin_dispatch(std::wstring_view module);
        int argc() const noexcept;
        wchar_t** argv() noexcept;
    };
}
