#include "parse_sid.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>

namespace account_sandbox::detail
{
PSID parse_sid(const std::wstring& text)
{
    PSID sid = nullptr;
    if (!ConvertStringSidToSidW(text.c_str(), &sid)) fail("ConvertStringSidToSidW");
    return sid;
}
}
