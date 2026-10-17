#include "main.h"
#include "../error.h"

// Reuse the unmodified file_lock.exe protocol implementation by compiling
// its entrypoint with a different name in this executable only.
int homegrowth_file_lock_entry();

namespace homegrowth
{
    int file_lock_main(int argc, wchar_t**)
    {
        if (argc != 1)
            invalid_argument("file_lock_arguments",
                "file_lock reads newline-delimited JSON from stdin; it accepts no arguments");
        return homegrowth_file_lock_entry();
    }
}
