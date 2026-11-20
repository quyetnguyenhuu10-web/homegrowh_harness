#pragma once

#include <string>
#include <string_view>
#include <vector>

namespace homegrowth
{
    // Public adapter contract shared by the executable's native module entries:
    // Windows wide arguments are converted only once to the pre-existing UTF-8
    // argv ABI. The implementation and ownership remain in src/runtime_argv.cpp.
    class runtime_argv final
    {
    public:
        runtime_argv(int argc, wchar_t** argv, std::string_view operation);
        int invoke(int (*entry)(int, char**));

    private:
        std::vector<std::string> strings_;
        std::vector<char*> pointers_;
    };
}
