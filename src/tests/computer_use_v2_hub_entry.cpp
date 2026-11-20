#include <computer_use_cli>
#include "../include/homegrowth_runtime_argv.h"
#include <exception>

// Isolated real Computer Use application adapter for transport tests.
// Never links or overwrites the user's active homegrowth_harness.exe.
int wmain(int argc, wchar_t** argv)
{
    if (argc != 5) return 2;
    try
    {
        return homegrowth::runtime_argv(argc - 2, argv + 2, "computer_use_v2_arguments")
            .invoke(computer_use_cli::run);
    }
    catch (const std::exception& error)
    {
        return computer_use_cli::dispatch_error(error.what());
    }
}
