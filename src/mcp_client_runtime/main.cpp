#include "main.h"
#include "../runtime_argv.h"
#include <mcp_runtime>
namespace homegrowth {
int mcp_client_runtime_main(int argc, wchar_t** argv) {
    runtime_argv arguments(argc, argv, "mcp_client_runtime_arguments");
    if (argc > 1 && std::wstring_view(argv[1]) == L"--stdio-sandbox")
        return arguments.invoke(mcp_runtime::stdio_sandbox);
    return arguments.invoke(mcp_runtime::run);
}
}
