#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Sddl.h>

#include "windows/capability/run.capability.support_public.h"

#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace
{
namespace fs = std::filesystem;
struct handle
{
    HANDLE raw = nullptr;
    ~handle() { if (raw) CloseHandle(raw); }
};
void require(bool value, const char* message)
{
    if (!value) throw std::runtime_error(message);
}
std::wstring current_user_sid()
{
    handle token;
    require(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.raw),
        "OpenProcessToken");
    DWORD bytes = 0;
    GetTokenInformation(token.raw, TokenUser, nullptr, 0, &bytes);
    require(bytes > 0, "GetTokenInformation size");
    std::vector<unsigned char> data(bytes);
    require(GetTokenInformation(token.raw, TokenUser, data.data(), bytes, &bytes),
        "GetTokenInformation TokenUser");
    LPWSTR output = nullptr;
    require(ConvertSidToStringSidW(
        reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid, &output),
        "ConvertSidToStringSidW");
    const std::wstring result(output);
    LocalFree(output);
    return result;
}
}

int wmain()
{
    try
    {
        const auto parent = fs::temp_directory_path();
        const auto root = parent / (L"hh_cap_store_fixture_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" +
            std::to_wstring(GetTickCount64()));
        require(fs::create_directory(root), "Fresh fixture root");
        struct fixture
        {
            fs::path root, parent;
            ~fixture()
            {
                if (root.parent_path() != parent ||
                    !root.filename().wstring().starts_with(L"hh_cap_store_fixture_"))
                    return;
                std::error_code ignored;
                fs::remove_all(root, ignored);
            }
        } cleanup{root, parent};
        const auto a = root / L"workspace_a";
        const auto b = root / L"workspace_b";
        // Regression: production uses <repo>/sandbox_state/capabilities,
        // but the sandbox_state parent does not exist on first launch.
        const auto store_parent = root / L"sandbox_state";
        const auto store = store_parent / L"capabilities";
        require(!fs::exists(store_parent), "Fixture parent must start missing");
        require(fs::create_directory(a) && fs::create_directory(b),
            "Fixture workspaces");
        const auto host_sid = current_user_sid();
        const auto first = account_sandbox::detail::load_or_create_workspace_cap_sid(
            store, a, host_sid);
        require(fs::is_directory(store_parent) && fs::is_directory(store),
            "Capability store must bootstrap exactly one missing parent");
        const auto again = account_sandbox::detail::load_or_create_workspace_cap_sid(
            store, fs::canonical(a), host_sid);
        const auto second = account_sandbox::detail::load_or_create_workspace_cap_sid(
            store, b, host_sid);
        const bool stable = first == again;
        const bool separate = first != second;
        bool rejected_unsafe_store = false;
        try
        {
            (void)account_sandbox::detail::load_or_create_workspace_cap_sid(
                a / L"untrusted_store", a, host_sid);
        }
        catch (const std::exception&)
        {
            rejected_unsafe_store = true;
        }
        require(!fs::exists(a / L"untrusted_store"),
            "Rejected workspace store must not create directories");
        bool rejected_missing_chain = false;
        try
        {
            (void)account_sandbox::detail::load_or_create_workspace_cap_sid(
                root / L"missing_outer" / L"missing_inner" / L"capabilities", a, host_sid);
        }
        catch (const std::exception&)
        {
            rejected_missing_chain = true;
        }
        require(rejected_missing_chain && !fs::exists(root / L"missing_outer"),
            "Missing multi-level ancestry must fail without recursive creation");
        std::size_t records = 0;
        for (const auto& entry : fs::directory_iterator(store))
            if (entry.path().extension() == L".sid") ++records;
        std::cout << "MISSING_PARENT_CREATED=" << fs::is_directory(store_parent) << '\n'
                  << "PERSISTED_SID_STABLE=" << stable << '\n'
                  << "WRITE_ROOT_SIDS_DISTINCT=" << separate << '\n'
                  << "WORKSPACE_STORE_REJECTED=" << rejected_unsafe_store << '\n'
                  << "CAPABILITY_RECORDS=" << records << '\n';
        return stable && separate && rejected_unsafe_store &&
            rejected_missing_chain && records == 2 ? 0 : 1;
    }
    catch (const std::exception& error)
    {
        std::cerr << "CAP_STORE_TEST_ERROR=" << error.what() << '\n';
        return 1;
    }
}
