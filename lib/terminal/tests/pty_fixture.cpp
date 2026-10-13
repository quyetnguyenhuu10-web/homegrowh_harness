#include <iostream>
#include <string>

// Minimal console program to test PTY output and interactive input directly.
int main()
{
    std::cout << "TERMINAL_PTY_READY\n" << std::flush;
    std::string input;
    if (!std::getline(std::cin, input)) return 6;
    std::cout << "TERMINAL_PTY_RECEIVED:" << input << "\n" << std::flush;
    return 0;
}
