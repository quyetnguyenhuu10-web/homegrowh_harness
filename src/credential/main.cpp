#include "main.h"
#include "../error.h"

// Reuse credential.exe's entrypoint with main renamed in this target only.
// Secret JSON passes directly through the original one-shot implementation.
int homegrowth_credential_entry();

namespace homegrowth
{
    int credential_main(int argc, wchar_t**)
    {
        if (argc != 1)
            invalid_argument("credential_arguments",
                "credential reads one JSON request from stdin; it accepts no arguments");
        return homegrowth_credential_entry();
    }
}
