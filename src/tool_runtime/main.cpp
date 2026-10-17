#include "main.h"
#include "../error.h"

// The original tool_runtime.exe entrypoint is compiled with only its main
// symbol renamed for the multi-call target. Its JSON and streaming protocols,
// including the original HHError and causes, remain untouched.
int homegrowth_tool_runtime_entry();

namespace homegrowth
{
    int tool_runtime_main(int argc, wchar_t**)
    {
        if (argc != 1)
            invalid_argument("tool_runtime_arguments",
                "tool_runtime accepts no arguments; requests arrive on stdin");
        return homegrowth_tool_runtime_entry();
    }
}
