#include <account_sandbox>
#include <iostream>
#include <stdexcept>

int main()
{
    using namespace account_sandbox;
    auto invalid = acquire_network_policy({}, static_cast<network_access>(42));
    if (invalid || !invalid.error || invalid.error->type != "invalid_argument"
        || nlohmann::json(*invalid.error).size() != 6)
        throw std::runtime_error("Invalid network mode was not rejected with six-field error");

    auto missing = acquire_network_policy({}, network_access::none);
    if (missing || !missing.error || missing.error->type != "invalid_argument")
        throw std::runtime_error("Missing sandbox identity was accepted");

    network_policy empty;
    if (empty.enforcing() || !empty.close() || !empty.close())
        throw std::runtime_error("Empty network lease close is not idempotent");
    network_policy moved = std::move(empty);
    if (moved.enforcing()) throw std::runtime_error("Empty moved lease became active");
    std::cout << "NETWORK_POLICY_CONTRACT=PASS\n";
    return 0;
}
