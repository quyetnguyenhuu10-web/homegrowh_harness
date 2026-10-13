#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Sddl.h>
#include <Aclapi.h>
#include <account_sandbox>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
namespace fs = std::filesystem;
void require(bool ok, const char* message)
{
    if (!ok) throw std::runtime_error(message);
}
struct local
{
    void* ptr = nullptr;
    explicit local(void* value = nullptr) : ptr(value) {}
    ~local() { if (ptr) LocalFree(ptr); }
};
std::wstring current_user_sid()
{
    HANDLE token = nullptr;
    require(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token), "OpenProcessToken");
    DWORD count = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &count);
    require(count > 0, "GetTokenInformation(size)");
    std::vector<unsigned char> buffer(count);
    const BOOL read = GetTokenInformation(token, TokenUser, buffer.data(), count, &count);
    CloseHandle(token);
    require(read, "GetTokenInformation(TokenUser)");
    LPWSTR text = nullptr;
    require(ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid,
        &text), "ConvertSidToStringSidW");
    local release(text);
    return text;
}
bool has_allowed_sid(const fs::path& file, PSID sid)
{
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    PACL dacl = nullptr;
    require(GetNamedSecurityInfoW(const_cast<LPWSTR>(file.c_str()), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl, nullptr,
        &descriptor) == ERROR_SUCCESS, "GetNamedSecurityInfoW");
    local free_descriptor(descriptor);
    if (!dacl) return false;
    for (DWORD i = 0; i < dacl->AceCount; ++i)
    {
        void* entry = nullptr;
        if (!GetAce(dacl, i, &entry)) continue;
        auto* header = static_cast<ACE_HEADER*>(entry);
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
        auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(entry);
        if (EqualSid(&ace->SidStart, sid)) return true;
    }
    return false;
}
}
int wmain()
{
    try
    {
        const auto parent = fs::temp_directory_path();
        const auto root = parent / (L"hh_codex_read_root_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" +
            std::to_wstring(GetTickCount64()));
        require(fs::create_directory(root), "Unable to create isolated root");
        struct cleanup
        {
            fs::path root, parent;
            ~cleanup()
            {
                if (root.parent_path() == parent &&
                    root.filename().wstring().starts_with(L"hh_codex_read_root_"))
                {
                    std::error_code ignored;
                    fs::remove_all(root, ignored);
                }
            }
        } guard{root, parent};
        const auto old_file = root / L"existing.txt";
        { std::ofstream file(old_file); file << "unchanged"; }
        const auto user = current_user_sid();
        const std::wstring sddl = L"D:P(A;;FA;;;" + user + L")(A;;FA;;;SY)";
        PSECURITY_DESCRIPTOR raw = nullptr;
        require(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.c_str(), SDDL_REVISION_1, &raw, nullptr), "ConvertStringSDDL");
        local descriptor(raw);
        require(SetFileSecurityW(root.c_str(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, raw),
            "SetFileSecurityW(isolate root)");
        PSID fake_sid = nullptr;
        require(ConvertStringSidToSidW(L"S-1-5-21-3300411001-3300411002-3300411003-9999",
            &fake_sid), "ConvertStringSidToSidW(fake group)");
        local fake_group(fake_sid);
        const bool before = !has_allowed_sid(root, fake_sid);
        const bool first = account_sandbox::provisioning::ensure_read_execute_root(
            root, L"S-1-5-21-3300411001-3300411002-3300411003-9999");
        const bool second = account_sandbox::provisioning::ensure_read_execute_root(
            root, L"S-1-5-21-3300411001-3300411002-3300411003-9999");
        const auto new_file = root / L"inherited.txt";
        { std::ofstream file(new_file); file << "new"; }
        const bool inherited = has_allowed_sid(new_file, fake_sid);
        // SetSecurityInfo on an inheriting read root propagates the new ACE
        // to existing children too, exactly as Codex's read-ACL setup does.
        const bool old_inherited = has_allowed_sid(old_file, fake_sid);
        std::cout << "BEFORE_MISSING=" << before
            << " FIRST_GRANTED=" << first
            << " SECOND_NOOP=" << !second
            << " NEW_CHILD_INHERITS=" << inherited
            << " EXISTING_CHILD_INHERITS=" << old_inherited << '\n';
        return before && first && !second && inherited && old_inherited ? 0 : 1;
    }
    catch (const std::exception& error)
    {
        std::cerr << "PROVISIONING_ACL_TEST_ERROR=" << error.what() << '\n';
        return 1;
    }
}
