#include "main.h"
#include "../include/homegrowth_error.h"
#include "../include/homegrowth_runtime_argv.h"

// Linked from the original Session V1 executable, with main() renamed by the
// opt-in multi-call target. All IPC commands and lifecycle logic are unchanged.
int homegrowth_session_runtime_entry(int argc, char** argv);

namespace homegrowth
{
    int session_runtime_main(int argc, wchar_t** argv)
    {
        if (argc != 2 || !argv[1] || !argv[1][0])
            invalid_argument("session_runtime_arguments", "Expected one nonempty IPC endpoint");

        runtime_argv arguments(argc, argv, "session_runtime_arguments");
        // The runtime already emits its original structured IPC errors.
        // Forward its exit status without replacing the error with a generic
        // process_exit or duplicating the JSON on stderr.
        return arguments.invoke(homegrowth_session_runtime_entry);
    }
}
