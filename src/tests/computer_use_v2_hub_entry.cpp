#include "../computer_use_v2/main.h"

// An isolated copy of the real Computer Use entrypoint for transport tests.
// Never links or overwrites the user's active homegrowth_harness.exe.
int wmain(int argc, wchar_t** argv)
{
    if (argc != 5) return 2;
    return homegrowth::computer_use_v2_main(argc - 2, argv + 2);
}
