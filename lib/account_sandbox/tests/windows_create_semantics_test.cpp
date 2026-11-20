#include "policy/filesystem_policy.shared_leaf.h"

#include <Windows.h>
#include <iostream>
#include <array>

namespace w = account_sandbox::windows_create;
namespace p = account_sandbox::filesystem_policy;

int main()
{
    static_assert(w::file_delete_on_close == 0x00001000u);
    static_assert(w::potentially_mutating_access & FILE_DELETE_CHILD);
    static_assert(w::potentially_mutating_access & DELETE);
    static_assert(w::potentially_mutating_access & WRITE_DAC);
    static_assert(w::potentially_mutating_access & WRITE_OWNER);
    static_assert(w::potentially_mutating_access & MAXIMUM_ALLOWED);
    static_assert(w::potentially_mutating_access & GENERIC_WRITE);

    constexpr std::array<std::uint32_t, 13> dangerous{
        FILE_WRITE_DATA, FILE_APPEND_DATA, FILE_WRITE_EA, FILE_DELETE_CHILD,
        FILE_WRITE_ATTRIBUTES, DELETE, WRITE_DAC, WRITE_OWNER,
        ACCESS_SYSTEM_SECURITY, MAXIMUM_ALLOWED, GENERIC_ALL, GENERIC_WRITE,
        FILE_ADD_SUBDIRECTORY
    };
    int checks = 0;
    bool ok = true;
    const auto check = [&](bool test) { ++checks; ok &= test; };
    for (auto mask : dangerous)
    {
        const auto kind = w::classify(mask, 0, w::disposition_open);
        check(kind == p::operation::open_with_write_access);
        p::request request;
        request.sandbox_identity_verified = true;
        request.kind = kind;
        request.target = p::location::outside_workspace;
        check(!p::decide(request).allow);
    }
    for (const auto disposition : {w::disposition_create, w::disposition_open_if,
        w::disposition_overwrite, w::disposition_overwrite_if,
        w::disposition_supersede, 0xffu})
        check(w::classify(GENERIC_READ, 0, disposition) != p::operation::open_read);

    check(w::classify(GENERIC_READ, w::file_delete_on_close,
        w::disposition_open) == p::operation::delete_on_close);
    check(w::classify(GENERIC_READ, w::file_open_by_file_id,
        w::disposition_open) == p::operation::open_through_link);
    check(w::classify(GENERIC_READ, w::file_open_reparse_point,
        w::disposition_open) == p::operation::open_through_link);
    check(w::classify(GENERIC_READ, 0,
        w::disposition_open) == p::operation::open_read);
    check(w::classify(FILE_READ_ATTRIBUTES, 0,
        w::disposition_open) == p::operation::open_read);
    std::cout << "WINDOWS_IRP_CREATE_SEMANTICS_CHECKS=" << checks
              << (ok ? " PASS\n" : " FAIL\n");
    return ok ? 0 : 1;
}
