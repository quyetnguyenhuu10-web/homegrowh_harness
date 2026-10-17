#include "validate_address.h"
#include <algorithm>
#include <cctype>
namespace message_hub::detail {
Status validate_address(const std::string& address) {
    if (address == "ipc.control" || address.empty() || address.size() > 128 ||
        !std::all_of(address.begin(), address.end(), [](unsigned char c) {
            return std::isalnum(c) || c == '.' || c == '_' || c == '-';
        })) return Status::failure(failure("register", "invalid_argument", "Invalid or reserved address", {{{"address", address}}}));
    return Status::success(true);
}
}
