#include <Windows.h>
#include <filesystem>
#include <fstream>
#include <string>
#include <string_view>
#include <vector>

namespace
{
    bool present(const wchar_t* path)
    {
        return GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES;
    }

    bool ready(const wchar_t* path)
    {
        for (int i = 0; i < 300; ++i)
        {
            if (present(path)) return true;
            Sleep(20);
        }
        return false;
    }
}

int wmain(int argc, wchar_t** argv)
{
    if (argc < 3) return 2;
    BOOL assigned = FALSE;
    if (!IsProcessInJob(GetCurrentProcess(), nullptr, &assigned) || !assigned) return 3;
    if (GetEnvironmentVariableW(L"HH_CLI_JOB_BOUND", nullptr, 0) == 0) return 4;

    if (std::wstring_view(argv[1]) == L"child")
    {
        std::ofstream pid(std::filesystem::path(argv[2]), std::ios::binary);
        if (!pid) return 5;
        pid << GetCurrentProcessId();
        pid.close();
        Sleep(INFINITE);
        return 6;
    }
    if (argc != 4 || std::wstring_view(argv[1]) != L"parent") return 7;

    wchar_t self[MAX_PATH] = {};
    if (!GetModuleFileNameW(nullptr, self, MAX_PATH)) return 8;
    std::wstring command = L"\"" + std::wstring(self) + L"\" child \"" + argv[2] + L"\"";
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION child{};
    std::vector<wchar_t> mutable_command(command.begin(), command.end());
    mutable_command.push_back(L'\0');
    // Same detached process flags used by the resident terminal runtime:
    // detached != Job breakaway, so the worker must remain Job-bound.
    if (!CreateProcessW(self, mutable_command.data(), nullptr, nullptr, FALSE,
            DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP,
            nullptr, nullptr, &startup, &child))
        return 9;
    CloseHandle(child.hThread);
    CloseHandle(child.hProcess);
    if (!ready(argv[2])) return 10;
    if (!ready(argv[3])) return 11;
    // Parent exits while the child deliberately remains alive.
    return 23;
}
