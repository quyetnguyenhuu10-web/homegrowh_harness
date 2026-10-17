#include "main.h"
#include "../error.h"
#include "../runtime_argv.h"

// Compiled from the original Session V2 entrypoint, not a reimplementation.
int homegrowth_session_runtime_v2_entry(int argc, char** argv);

namespace homegrowth
{
    int session_runtime_v2_main(int argc, wchar_t** argv)
    {
        if (argc != 2 || !argv[1] || !argv[1][0])
            invalid_argument("session_runtime_v2_arguments", "Expected one nonempty IPC endpoint");

        runtime_argv arguments(argc, argv, "session_runtime_v2_arguments");
        // Preserve the original runtime's error report and result verbatim.
        return arguments.invoke(homegrowth_session_runtime_v2_entry);
    }
}
