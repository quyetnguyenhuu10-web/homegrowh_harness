#include "desktop.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <bcrypt.h>
#include <array>
#include <sstream>
#include <iomanip>
#include <memory>
namespace account_sandbox::detail
{
namespace
{
    struct desktop_descriptor_owner
    {
        void* ptr;
        explicit desktop_descriptor_owner(void* value) : ptr(value) {}
        desktop_descriptor_owner(const desktop_descriptor_owner&) = delete;
        desktop_descriptor_owner& operator=(const desktop_descriptor_owner&) = delete;
        ~desktop_descriptor_owner()
        {
            if (ptr && LocalFree(ptr)) record_cleanup("LocalFree", GetLastError());
        }
    };
}
std::unique_ptr<private_desktop> make_private_desktop(
    const std::wstring& caller_sid, const std::wstring& sandbox_sid,
    const std::wstring& capability_sid,
    bool low_integrity)
{
    // From Codex desktop.rs: separate ACL owner and sandbox participant,
    // instead of granting the new account access to Winsta0\\Default.
    // The host retains the desktop handle while the runner is alive.
    std::wostringstream dacl;
    dacl << L"D:P(A;;0x" << std::hex << desktop_full_access << L";;;"
         << caller_sid << L")(A;;0x" << desktop_participant_access
         << L";;;" << sandbox_sid << L")";
    // This is a brand-new desktop owned by the current launch. The
    // capability-only WRITE_RESTRICTED child must satisfy its second
    // access check when User32 initializes on this desktop. Granting
    // its random per-launch SID rights HERE grants no filesystem
    // rights outside the workspace or on the shared window station.
    if (!capability_sid.empty())
        dacl << L"(A;;0x" << desktop_participant_access << L";;;"
             << capability_sid << L")";
    if (low_integrity)
        dacl << L"S:(ML;;NW;;;LW)";
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
        dacl.str().c_str(), SDDL_REVISION_1, &descriptor, nullptr))
        fail("ConvertStringSecurityDescriptorToSecurityDescriptorW(private desktop)");
    desktop_descriptor_owner security_descriptor{descriptor};
    SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor, FALSE};

    std::array<unsigned char, 16> random{};
    const auto random_status = BCryptGenRandom(nullptr, random.data(),
        static_cast<ULONG>(random.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    if (random_status < 0) nt_fail("BCryptGenRandom(private desktop)", random_status);
    std::wostringstream name;
    name << L"HhSandboxDesktop-" << std::hex << std::setfill(L'0');
    for (auto byte : random) name << std::setw(2) << static_cast<unsigned>(byte);

    auto result = std::make_unique<private_desktop>();
    result->name = name.str();
    result->desk = CreateDesktopW(result->name.c_str(), nullptr, nullptr,
        0, desktop_full_access, &attributes);
    if (!result->desk) fail("CreateDesktopW(private desktop)");
    return result;
}
}
