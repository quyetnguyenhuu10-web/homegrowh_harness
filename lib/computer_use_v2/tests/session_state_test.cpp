#include <computer_use_v2>
#include <computer_use_v2_resident.contract.h>
#include "session_state.h"

#include <iostream>
#include <stdexcept>

namespace
{
void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}

void inactive()
{
    const auto guarded = computer_use_v2::detail::require_active_session("state_fixture");
    require(!guarded.value && guarded.error.has_value(), "inactive state admitted an operation");
    const auto& failure = *guarded.error;
    require(failure.source == "computer_use_v2" && failure.operation == "state_fixture" &&
                failure.type == "session_inactive" && failure.data.empty() && failure.causes.empty(),
            "registration guard changed its original error contract");
    const nlohmann::json encoded = failure;
    require(encoded.size() == 6 && encoded.at("data").is_array() && encoded.at("causes").is_array(),
            "registration guard lost its six-field envelope");
    const auto query = computer_use_v2::computer_use(0, std::nullopt, std::nullopt);
    require(!query.value && query.error && query.error->type == "session_inactive" &&
                query.error->operation == "computer_use",
            "Public entry bypassed the state guard");
}
} // namespace

int main()
{
    try
    {
        // A process-local state fixture only: no file-backed registration,
        // overlay, cursor theme, window enumeration or input injection.
        computer_use_v2::detail::enter_resident_session_mode();
        inactive();
        auto activated = computer_use_v2::register_session();
        require(activated.value && !activated.error && activated.value->at("active") == true,
                "Public registration did not activate its native state owner");
        require(computer_use_v2::detail::require_active_session("state_fixture").value.has_value(),
                "registration and GUI guard do not share one state owner");
        auto repeated = computer_use_v2::register_session();
        require(repeated.value && repeated.value->at("active") == true && !repeated.error,
                "repeat registration changed behavior");
        auto cancelled = computer_use_v2::cancel_session();
        require(cancelled.value && cancelled.value->at("active") == false && !cancelled.error,
                "Public cancellation did not update the same state owner");
        inactive();
        auto cancelled_again = computer_use_v2::cancel_session();
        require(cancelled_again.value && cancelled_again.value->at("active") == false &&
                    !cancelled_again.error,
                "repeat cancellation changed behavior");
        require(computer_use_v2::register_session().value.has_value(), "fixture reactivation failed");
        computer_use_v2::detail::enter_resident_session_mode();
        inactive();
        std::cout << "Computer Use process-local registration and inactive-guard contract PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
