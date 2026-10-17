#include "sid_text.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>

namespace account_sandbox::detail
{
std::wstring sid_text(PSID sid)
{
    LPWSTR value = nullptr;
    if (!ConvertSidToStringSidW(sid, &value)) fail("ConvertSidToStringSidW");
    struct sid_string_owner
    {
        LPWSTR value;
        ~sid_string_owner()
        {
            if (value && LocalFree(value)) record_cleanup("LocalFree", GetLastError());
        }
    } scoped{value};
    return value;
}
}
