#pragma once

#include <string>
#include <string_view>
#include <vector>

namespace homegrowth
{
    // Adapt the Windows-wide dispatcher arguments to the original executable's
    // UTF-8 argv contract without changing the Session runtime implementation.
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
