#include "safe_utf8.h"
#include "strip_ansi.h"
#include "output_tail.h"
#include <iostream>
#include <stdexcept>
#include <string>

int main()
{
    using namespace shell::detail;
    if (safe_utf8(std::string("A\xff", 2)) != std::string("A\xef\xbf\xbd", 4))
        throw std::runtime_error("invalid UTF-8 was not replaced");
    if (strip_ansi("\x1b[31mred\x1b[0m") != "red")
        throw std::runtime_error("ANSI formatting changed");
    const auto [tail, shortened] = output_tail("123456", 4, 2000);
    if (tail != "3456" || !shortened)
        throw std::runtime_error("byte output tail changed");
    const auto [full, unmodified] = output_tail("one\ntwo", 30 * 1024, 2000);
    if (full != "one\ntwo" || unmodified)
        throw std::runtime_error("short output changed");
    std::cout << "Shell leaf formatting contract passed\n";
    return 0;
}
