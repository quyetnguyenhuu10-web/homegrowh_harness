#include "token_user_sid.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <cstddef>
#include <vector>

namespace account_sandbox::detail
{
std::wstring token_user_sid(HANDLE token)
{
    DWORD size = 0;
    if (GetTokenInformation(token, TokenUser, nullptr, 0, &size) ||
        GetLastError() != ERROR_INSUFFICIENT_BUFFER || !size) fail("GetTokenInformation(size)");
    std::vector<std::byte> buffer(size);
    if (!GetTokenInformation(token, TokenUser, buffer.data(), size, &size))
        fail("GetTokenInformation");

    LPWSTR text = nullptr;
    if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid, &text))
        fail("ConvertSidToStringSidW");
    struct text_owner
    {
        LPWSTR value;
        ~text_owner()
        {
            if (value && LocalFree(value)) record_cleanup("LocalFree", GetLastError());
        }
    } scoped{text};
    return text;
}
}
