#include <homegrowh_harness>

#include <cstdlib>
#include <iostream>

int main()
{
    // A consumer receives Session V2 types solely through the aggregate's
    // public include/link contract; no V1 include path may be required.
    sessions_v2::SessionConfig config;
    (void)config;
    auto registered = event_port::port(event_port::Register{"public-header-test", {}});
    if (registered.error)
    {
        std::cerr << nlohmann::json(*registered.error).dump() << '\n';
        return EXIT_FAILURE;
    }
    auto closed = event_port::port(event_port::Close{*registered.value});
    if (closed.error)
    {
        std::cerr << nlohmann::json(*closed.error).dump() << '\n';
        return EXIT_FAILURE;
    }
    return EXIT_SUCCESS;
}
