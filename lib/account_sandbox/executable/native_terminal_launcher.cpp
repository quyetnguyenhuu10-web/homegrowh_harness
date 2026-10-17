#include "windows/process/native_terminal_launcher_main.public.h"

int wmain(int argc, wchar_t** argv)
{
    return account_sandbox::detail::native_terminal_launcher_main(argc, argv);
}
