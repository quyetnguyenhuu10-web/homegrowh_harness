#include "validate_worker_arguments.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
void validate_worker_arguments(int argc, wchar_t** argv)
    {
        if (argc != 10 || std::wstring_view(argv[1]) != L"--worker"
            || std::wstring_view(argv[8]) != L"--args-file")
            invalid("Invalid worker arguments");
    }
}
