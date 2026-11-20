#include <session/session_internal.h>
#include <future>
#include <iostream>
int main()
{
    std::stop_source cancellation;
    std::promise<void> signalled;
    auto signal = signalled.get_future();
    std::stop_callback callback(cancellation.get_token(), [&] { signalled.set_value(); });
    sessions_v2::detail::SessionTimeout timeout(20, cancellation);
    if (signal.wait_for(std::chrono::seconds(2)) != std::future_status::ready || !timeout.expired()) return 1;
    std::stop_source untouched;
    { sessions_v2::detail::SessionTimeout cancelled(10000, untouched); cancelled.cancel(); }
    if (untouched.stop_requested()) return 1;
    std::cout << "Session timeout signals cancellation and preserves caller process PASS\n";
    return 0;
}
