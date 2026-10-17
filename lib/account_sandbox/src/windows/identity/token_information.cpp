#include "token_information.h"
#include "error/error.shared_leaf.h"

namespace account_sandbox::detail
{
std::vector<std::byte> token_information(HANDLE token, TOKEN_INFORMATION_CLASS type)
{
    DWORD size = 0;
    if (GetTokenInformation(token, type, nullptr, 0, &size) ||
        GetLastError() != ERROR_INSUFFICIENT_BUFFER || !size) fail("GetTokenInformation(size)");
    std::vector<std::byte> buffer(size);
    if (!GetTokenInformation(token, type, buffer.data(), size, &size))
        fail("GetTokenInformation");
    return buffer;
}
}
