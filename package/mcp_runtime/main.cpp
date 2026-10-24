#include <mcp_runtime>
#include <string_view>
int main(int argc, char** argv) {
    if (argc > 1 && std::string_view(argv[1]) == "--stdio-sandbox")
        return mcp_runtime::stdio_sandbox(argc, argv);
    return mcp_runtime::run(argc, argv);
}
