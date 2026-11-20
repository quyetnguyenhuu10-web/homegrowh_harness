#include "main.h"
#include "../include/homegrowth_runtime_argv.h"
#include "../include/homegrowth_error.h"

// Reuse the original Session V1 loop implementation only when explicitly
// selected. The standalone sessions_loop executable is unchanged.
int homegrowth_sessions_loop_entry(int argc, char** argv);

namespace homegrowth
{
    int sessions_loop_main(int argc, wchar_t** argv)
    {
        if (argc != 2 || argv[1] == nullptr || argv[1][0] == L'\0')
            invalid_argument("sessions_loop_arguments", "Expected one nonempty config.json path");
        runtime_argv arguments(argc, argv, "sessions_loop_arguments");
        return arguments.invoke(homegrowth_sessions_loop_entry);
    }
}
