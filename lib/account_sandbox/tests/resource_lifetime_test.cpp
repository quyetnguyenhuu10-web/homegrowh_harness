#include "windows/resource.h"
#include <iostream>
#include <stdexcept>
#include <utility>

namespace
{
void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
DWORD handle_count()
{
    DWORD count = 0;
    require(GetProcessHandleCount(GetCurrentProcess(), &count) != FALSE, "handle count failed");
    return count;
}
} // namespace
int main()
{
    using account_sandbox::detail::handle;
    using account_sandbox::detail::local_alloc;
    try
    {
        const auto before = handle_count();
        {
            handle first(CreateEventW(nullptr, TRUE, FALSE, nullptr));
            handle second(CreateEventW(nullptr, TRUE, FALSE, nullptr));
            require(first && second && handle_count() == before + 2, "event ownership setup failed");
            const auto raw = second.get();
            first = std::move(second);
            require(first.get() == raw && !second && handle_count() == before + 1,
                    "move assignment did not close the previous owned handle");
            handle moved(std::move(first));
            require(moved.get() == raw && !first, "move construction copied ownership");
        }
        require(handle_count() == before, "resource destructor leaked an owned handle");
        {
            local_alloc first(LocalAlloc(LMEM_FIXED, 32));
            local_alloc second(LocalAlloc(LMEM_FIXED, 64));
            require(first && second, "local allocation setup failed");
            const auto raw = second.ptr;
            first = std::move(second);
            require(first.ptr == raw && !second, "local allocation move assignment lost ownership");
            local_alloc moved(std::move(first));
            require(moved.ptr == raw && !first && LocalSize(moved.ptr) >= 64,
                    "local allocation move construction lost its live block");
        }
        std::cout << "Native resource move, close and last-owner cleanup PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
