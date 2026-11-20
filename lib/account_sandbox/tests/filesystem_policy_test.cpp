#include "policy/filesystem_policy.shared_leaf.h"

#include <array>
#include <iostream>

namespace p = account_sandbox::filesystem_policy;

int main()
{
    constexpr std::array mutations{
        p::operation::open_with_write_access,
        p::operation::create_or_overwrite,
        p::operation::delete_on_close,
        p::operation::write_data,
        p::operation::append_data,
        p::operation::rename,
        p::operation::replace,
        p::operation::delete_file,
        p::operation::delete_directory,
        p::operation::set_security,
        p::operation::set_metadata,
        p::operation::unknown_mutation,
        p::operation::file_system_control,
        p::operation::raw_volume_access,
        p::operation::link_hard,
        p::operation::link_reparse,
        p::operation::remove_or_change_reparse,
        p::operation::open_through_link,
    };
    int checks = 0;
    const auto verify = [&](bool actual, const char* description) {
        ++checks;
        if (!actual) { std::cerr << "FAIL " << description << '\n'; return false; }
        return true;
    };
    bool ok = true;
    for (auto op : mutations)
    {
        p::request r;
        r.sandbox_identity_verified = true;
        r.kind = op;
        r.target = p::location::outside_workspace;
        ok &= verify(!p::decide(r).allow, "outside mutation blocked");
        r.target = p::location::inside_workspace;
        ok &= verify(p::decide(r).allow == !p::is_link_action(op),
            "inside mutation allowed except link");
        r.target = p::location::unresolved;
        ok &= verify(!p::decide(r).allow, "unresolved mutation blocked");
        r.target = p::location::inside_workspace;
        r.allow_workspace_write = false;
        ok &= verify(!p::decide(r).allow, "read-only mutation blocked");
    }
    for (auto op : {p::operation::open_read, p::operation::open_execute})
    {
        p::request r;
        r.sandbox_identity_verified = true;
        r.kind = op;
        r.target = p::location::outside_workspace;
        ok &= verify(p::decide(r).allow, "read/execute outside allowed");
        r.any_link_in_resolved_path = true;
        ok &= verify(!p::decide(r).allow, "links rejected even on read");
        r.any_link_in_resolved_path = false;
        r.sandbox_identity_verified = false;
        ok &= verify(!p::decide(r).allow, "missing identity fail closed");
    }
    for (auto op : {p::operation::rename, p::operation::replace, p::operation::link_hard})
    {
        p::request r;
        r.sandbox_identity_verified = true;
        r.target = p::location::inside_workspace;
        r.kind = op;
        r.has_destination = true;
        r.destination = p::location::outside_workspace;
        ok &= verify(!p::decide(r).allow, "destination outside blocked");
        r.destination = p::location::unresolved;
        ok &= verify(!p::decide(r).allow, "unknown destination blocked");
    }
    std::cout << "ACCOUNT_SANDBOX_FILESYSTEM_POLICY_TESTS=" << checks
              << (ok ? " PASS\n" : " FAIL\n");
    return ok ? 0 : 1;
}
