#pragma once

namespace homegrowth
{
    // The original shell_tool entrypoint is linked in as a separate
    // compilation unit. Each call runs in a fresh OS process.
    int shell_tool_main(int argc, wchar_t** argv);
}
