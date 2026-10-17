#include "lookup_group_sid_operation.h"
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <Aclapi.h>
#include <Sddl.h>
#include <lm.h>
#include <bcrypt.h>
#include <array>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace account_sandbox::provisioning::steps
{
    using namespace account_sandbox::detail;
    namespace {
struct local_free
        {
            void* data = nullptr;
            explicit local_free(void* ptr = nullptr) : data(ptr) {}
            local_free(const local_free&) = delete;
            local_free& operator=(const local_free&) = delete;
            ~local_free() { if (data && LocalFree(data)) record_cleanup("LocalFree(provisioning)", GetLastError()); }
        };

    }
std::wstring lookup_group_sid_operation(const std::wstring& group_name)
    {
        DWORD sid_size = 0, domain_size = 0;
        SID_NAME_USE use{};
        if (LookupAccountNameW(nullptr, group_name.c_str(), nullptr, &sid_size,
            nullptr, &domain_size, &use) || GetLastError() != ERROR_INSUFFICIENT_BUFFER || !sid_size)
            fail("LookupAccountNameW(group size)");
        std::vector<unsigned char> sid(sid_size);
        std::wstring domain(domain_size, L'\0');
        if (!LookupAccountNameW(nullptr, group_name.c_str(), sid.data(),
            &sid_size, domain.data(), &domain_size, &use)) fail("LookupAccountNameW(group)");
        if (use != SidTypeAlias && use != SidTypeGroup) invalid("Resolved SID is not a group");
        LPWSTR string_sid = nullptr;
        if (!ConvertSidToStringSidW(sid.data(), &string_sid)) fail("ConvertSidToStringSidW");
        local_free allocated(string_sid);
        return string_sid;
    }
}
