#include "environment.h"
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <map>

namespace account_sandbox::detail
{
    std::wstring environment_value(const wchar_t* key)
    {
        SetLastError(ERROR_SUCCESS);
        const DWORD size = GetEnvironmentVariableW(key, nullptr, 0);
        if (!size) {
            const DWORD code = GetLastError();
            if (code == ERROR_SUCCESS || code == ERROR_ENVVAR_NOT_FOUND) return {};
            throw failure("GetEnvironmentVariableW(size)", code);
        }
        std::wstring value(size, L'\0');
        const DWORD count = GetEnvironmentVariableW(key, value.data(), size);
        if (!count) fail("GetEnvironmentVariableW");
        if (count >= size) throw ErrorException({"account_sandbox", "environment", "size_changed",
            "Environment value changed during retrieval", {{{"api", "GetEnvironmentVariableW"},
                {"capacity", size}, {"returned", count}}}, {}});
        value.resize(count);
        return value;
    }
    std::wstring child_environment(const std::filesystem::path& workspace,
        const std::wstring& executable_path, const std::wstring& executable_pathext,
        environment_source source, const std::map<std::wstring, std::wstring>& overrides)
    {
        const auto home = workspace / L".account_sandbox";
        const auto temp = home / L"temp";
        std::filesystem::create_directories(temp);
        struct environment_owner
        {
            wchar_t* block;
            ~environment_owner()
            { if (block && !FreeEnvironmentStringsW(block)) record_cleanup("FreeEnvironmentStringsW", GetLastError()); }
        } owned{GetEnvironmentStringsW()};
        if (!owned.block) fail("GetEnvironmentStringsW");
        struct case_order
        {
            bool operator()(const std::wstring& a, const std::wstring& b) const
            { return _wcsicmp(a.c_str(), b.c_str()) < 0; }
        };
        std::map<std::wstring, std::wstring, case_order> values;
        for (const wchar_t* entry = owned.block; *entry; entry += wcslen(entry) + 1)
        {
            const std::wstring item(entry);
            const auto equals = item.find(L'=', item[0] == L'=' ? 1 : 0);
            if (equals != std::wstring::npos) {
                const auto key = item.substr(0, equals);
                bool keep = source == environment_source::account_profile;
                // Native launch retains Windows system discovery variables,
                // not the host's credential/application environment.
                for (const auto* system_key : {L"SystemRoot", L"WINDIR", L"ComSpec", L"SystemDrive", L"OS",
                    L"PROCESSOR_ARCHITECTURE", L"PROCESSOR_IDENTIFIER", L"PROCESSOR_LEVEL", L"PROCESSOR_REVISION",
                    L"NUMBER_OF_PROCESSORS", L"ProgramFiles", L"ProgramFiles(x86)", L"ProgramW6432", L"ProgramData"})
                    keep = keep || _wcsicmp(key.c_str(), system_key) == 0;
                if (keep) values[key] = item.substr(equals + 1);
            }
        }
        for (const auto* key : {L"TEMP", L"TMP"}) values[key] = temp.wstring();
        for (const auto* key : {L"USERPROFILE", L"HOME", L"APPDATA", L"LOCALAPPDATA"}) values[key] = home.wstring();
        // Use the invoking developer's command discovery environment, like
        // Codex's explicit env_map, rather than the new sandbox user's fresh
        // profile PATH. No full environment block is inherited: secrets,
        // credentials and host writable profile/cache roots stay isolated.
        if (source == environment_source::caller_system || !executable_path.empty()) values[L"PATH"] = executable_path;
        if (source == environment_source::caller_system || !executable_pathext.empty()) values[L"PATHEXT"] = executable_pathext;
        for (const auto& [key, value] : overrides)
        {
            if (key.empty() || key[0] == L'=' || key.find(L'=') != std::wstring::npos
                || key.find(L'\0') != std::wstring::npos || value.find(L'\0') != std::wstring::npos)
                invalid("Invalid sandbox environment override");
            values[key] = value;
        }
        std::wstring output;
        for (const auto& [key, value] : values)
        { output += key; output += L'='; output += value; output += L'\0'; }
        output += L'\0';
        return output;
    }
}
