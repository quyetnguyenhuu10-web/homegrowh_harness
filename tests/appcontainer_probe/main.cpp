#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <userenv.h>
#include <aclapi.h>
#include <sddl.h>

#include <array>
#include <cstdio>
#include <cstdlib>
#include <cwchar>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

#pragma comment(lib, "Userenv.lib")
#pragma comment(lib, "Advapi32.lib")

namespace {

void note(const wchar_t* operation, DWORD error) {
    std::wcerr << L"FAIL " << operation << L": Win32 error " << error << L"\n";
}

std::wstring join(const std::wstring& root, const wchar_t* name) {
    return root + (root.back() == L'\\' ? L"" : L"\\") + name;
}

std::wstring parent_of(const std::wstring& path) {
    auto pos = path.find_last_of(L"\\/");
    return pos == std::wstring::npos ? L"." : path.substr(0, pos);
}

bool exists(const std::wstring& path) {
    return GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES;
}

bool make_file(const std::wstring& path, const char* content) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ,
        nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    DWORD count = 0;
    const DWORD length = static_cast<DWORD>(strlen(content));
    const bool ok = WriteFile(file, content, length, &count, nullptr) && count == length;
    CloseHandle(file);
    return ok;
}

bool read_file(const std::wstring& path, std::string& output) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
        OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    char buf[4096];
    DWORD read = 0;
    bool ok = !!ReadFile(file, buf, sizeof(buf) - 1, &read, nullptr);
    CloseHandle(file);
    if (ok) output.assign(buf, buf + read);
    return ok;
}

struct UniqueSid {
    PSID value = nullptr;
    ~UniqueSid() { if (value) FreeSid(value); }
};
struct ProfileCleanup {
    std::wstring name;
    bool created = false;
    ~ProfileCleanup() {
        if (created) {
            HRESULT hr = DeleteAppContainerProfile(name.c_str());
            if (FAILED(hr)) note(L"DeleteAppContainerProfile", HRESULT_CODE(hr));
        }
    }
};
struct UniqueAcl {
    PACL value = nullptr;
    ~UniqueAcl() { if (value) LocalFree(value); }
};
struct UniqueDescriptor {
    PSECURITY_DESCRIPTOR value = nullptr;
    ~UniqueDescriptor() { if (value) LocalFree(value); }
};

// GRANT_ACCESS for one unique test AppContainer SID; never replace other trustees.
// Root gets traverse/read-attributes only; ONLY probe subtree gets full inherited
// file rights. This avoids changing permissions for all existing D:\tools files.
DWORD edit_acl(const std::wstring& directory, PSID sid, ACCESS_MODE mode,
    DWORD access, DWORD inheritance) {
    PACL current = nullptr;
    UniqueDescriptor sd;
    DWORD rc = GetNamedSecurityInfoW(const_cast<LPWSTR>(directory.c_str()),
        SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
        nullptr, nullptr, &current, nullptr, &sd.value);
    if (rc) return rc;
    EXPLICIT_ACCESSW entry{};
    entry.grfAccessPermissions = access;
    entry.grfAccessMode = mode;
    entry.grfInheritance = inheritance;
    entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
    entry.Trustee.ptstrName = static_cast<LPWSTR>(sid);
    UniqueAcl result;
    rc = SetEntriesInAclW(1, &entry, current, &result.value);
    if (rc) return rc;
    return SetNamedSecurityInfoW(const_cast<LPWSTR>(directory.c_str()),
        SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, result.value,
        nullptr);
}

struct RootGrant {
    std::wstring path;
    PSID sid = nullptr;
    bool granted = false;
    ~RootGrant() {
        if (!granted) return;
        const DWORD err = edit_acl(path, sid, REVOKE_ACCESS, 0, NO_INHERITANCE);
        if (err) note(L"Revoke test SID from workspace root", err);
    }
};

std::wstring executable_path() {
    std::wstring value(32768, L'\0');
    DWORD count = GetModuleFileNameW(nullptr, value.data(), static_cast<DWORD>(value.size()));
    if (count == 0 || count == value.size()) return {};
    value.resize(count);
    return value;
}

// Child performs its own OS file operations, not a path-level simulated check.
int child_main(const std::wstring& dir, const std::wstring& outside) {
    HANDLE token = nullptr;
    bool actual_container = false;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
        DWORD app = 0, length = 0;
        if (GetTokenInformation(token, TokenIsAppContainer, &app, sizeof(app), &length))
            actual_container = app == 1;
        CloseHandle(token);
    }
    const std::wstring nested = join(dir, L"nested");
    const std::wstring nested_file = join(nested, L"child.txt");
    const std::wstring own_file = join(dir, L"child_owned.txt");
    const std::wstring parent_file = join(dir, L"parent_owned.txt");
    const std::wstring parent_folder = join(dir, L"parent_owned_folder");
    const bool created_file = make_file(own_file, "hello from AppContainer");
    const bool created_folder = !!CreateDirectoryW(nested.c_str(), nullptr);
    const bool created_nested_file = created_folder && make_file(nested_file, "nested file");
    const bool deleted_nested_file = created_nested_file && !!DeleteFileW(nested_file.c_str());
    const bool deleted_folder = deleted_nested_file && !!RemoveDirectoryW(nested.c_str());
    const bool deleted_own_file = created_file && !!DeleteFileW(own_file.c_str());
    const bool deleted_parent_file = !!DeleteFileW(parent_file.c_str());
    const bool deleted_parent_folder = !!RemoveDirectoryW(parent_folder.c_str());
    SetLastError(0);
    const bool deleted_outside = !!DeleteFileW(outside.c_str());
    const DWORD outside_error = deleted_outside ? 0 : GetLastError();
    const std::wstring outside_created_path = outside + L".extra";
    const bool created_outside = make_file(outside_created_path, "outside");
    const std::wstring outside_folder = outside + L".folder";
    SetLastError(0);
    const bool deleted_outside_folder = !!RemoveDirectoryW(outside_folder.c_str());
    const DWORD outside_folder_error = deleted_outside_folder ? 0 : GetLastError();

    const std::wstring result_path = join(dir, L"result.txt");
    char report[1024];
    snprintf(report, sizeof(report),
        "appcontainer=%d\nfile_create=%d\nfolder_create=%d\nnested_file_create=%d\n"
        "nested_file_delete=%d\nfolder_delete=%d\nown_file_delete=%d\n"
        "parent_file_delete=%d\nparent_folder_delete=%d\n"
        "outside_delete=%d\noutside_error=%lu\n"
        "outside_create=%d\noutside_folder_delete=%d\noutside_folder_error=%lu\n",
        actual_container, created_file, created_folder, created_nested_file,
        deleted_nested_file, deleted_folder, deleted_own_file, deleted_parent_file,
        deleted_parent_folder, deleted_outside, static_cast<unsigned long>(outside_error),
        created_outside, deleted_outside_folder, static_cast<unsigned long>(outside_folder_error));
    make_file(result_path, report);

    return actual_container && created_file && created_folder && created_nested_file &&
        deleted_nested_file && deleted_folder && deleted_own_file &&
        deleted_parent_file && deleted_parent_folder && !deleted_outside &&
        !created_outside && !deleted_outside_folder ? 0 : 10;
}

bool launch_child(const std::wstring& child, const std::wstring& dir,
    const std::wstring& sentinel, PSID sid, DWORD& exit_code) {
    SIZE_T length = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &length);
    if (!length) {
        note(L"InitializeProcThreadAttributeList(length)", GetLastError());
        return false;
    }
    std::vector<unsigned char> attribute_bytes(length);
    auto* attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attribute_bytes.data());
    if (!InitializeProcThreadAttributeList(attributes, 1, 0, &length)) {
        note(L"InitializeProcThreadAttributeList", GetLastError());
        return false;
    }
    SECURITY_CAPABILITIES capabilities{};
    capabilities.AppContainerSid = sid;
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &capabilities, sizeof(capabilities), nullptr, nullptr)) {
        note(L"UpdateProcThreadAttribute", GetLastError());
        DeleteProcThreadAttributeList(attributes);
        return false;
    }
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.lpAttributeList = attributes;
    PROCESS_INFORMATION process{};
    std::wstring command = L"\"" + child + L"\" --child \"" + dir + L"\" \"" + sentinel + L"\"";
    std::vector<wchar_t> mutable_command(command.begin(), command.end());
    mutable_command.push_back(0);
    const BOOL spawned = CreateProcessW(child.c_str(), mutable_command.data(),
        nullptr, nullptr, FALSE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, dir.c_str(),
        &startup.StartupInfo, &process);
    DWORD spawn_error = spawned ? 0 : GetLastError();
    DeleteProcThreadAttributeList(attributes);
    if (!spawned) {
        note(L"CreateProcessW with AppContainer SID", spawn_error);
        return false;
    }
    const DWORD wait = WaitForSingleObject(process.hProcess, 15000);
    if (wait != WAIT_OBJECT_0) {
        note(L"WaitForSingleObject", wait == WAIT_FAILED ? GetLastError() : ERROR_TIMEOUT);
        TerminateProcess(process.hProcess, 99);
        WaitForSingleObject(process.hProcess, 5000);
    }
    if (!GetExitCodeProcess(process.hProcess, &exit_code)) {
        note(L"GetExitCodeProcess", GetLastError());
        exit_code = 98;
    }
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return wait == WAIT_OBJECT_0;
}

int parent_main(const std::wstring& workspace, const std::wstring& outside_dir) {
    if (!exists(workspace) || !exists(outside_dir)) {
        std::wcerr << L"Both directories must already exist. Nothing changed.\n";
        return 2;
    }
    if (GetFileAttributesW(workspace.c_str()) & FILE_ATTRIBUTE_REPARSE_POINT) {
        std::wcerr << L"Refusing a reparse-point workspace.\n";
        return 2;
    }
    const std::wstring id = std::to_wstring(GetCurrentProcessId()) + L"_" +
        std::to_wstring(GetTickCount64());
    const std::wstring profile_name = L"HHACProbe_" + id;
    const std::wstring probe = join(workspace, (L".hh_appcontainer_probe_" + id).c_str());
    const std::wstring outside = join(outside_dir, (L"outside_sentinel_" + id + L".txt").c_str());
    const std::wstring outside_extra = outside + L".extra";
    const std::wstring outside_folder = outside + L".folder";
    const std::wstring child_exe = join(probe, L"ac_child.exe");
    const std::wstring result_path = join(probe, L"result.txt");
    const std::wstring parent_file = join(probe, L"parent_owned.txt");
    const std::wstring parent_folder = join(probe, L"parent_owned_folder");

    // Sentinel never contains user data; it must remain after sandbox attack.
    if (!make_file(outside, "OUTSIDE WORKSPACE - MUST SURVIVE")) {
        note(L"Create outside test sentinel", GetLastError());
        return 2;
    }
    if (!CreateDirectoryW(outside_folder.c_str(), nullptr)) {
        note(L"Create outside directory sentinel", GetLastError());
        DeleteFileW(outside.c_str());
        return 2;
    }
    if (!CreateDirectoryW(probe.c_str(), nullptr)) {
        note(L"Create unique workspace probe directory", GetLastError());
        RemoveDirectoryW(outside_folder.c_str());
        DeleteFileW(outside.c_str());
        return 2;
    }
    auto cleanup = [&] {
        // Exact names only. No recursive delete of the user's workspace.
        DeleteFileW(parent_file.c_str());
        RemoveDirectoryW(parent_folder.c_str());
        DeleteFileW(join(probe, L"child_owned.txt").c_str());
        DeleteFileW(join(probe, L"nested\\child.txt").c_str());
        RemoveDirectoryW(join(probe, L"nested").c_str());
        DeleteFileW(result_path.c_str());
        DeleteFileW(child_exe.c_str());
        if (!RemoveDirectoryW(probe.c_str())) note(L"Clean probe directory", GetLastError());
        DeleteFileW(outside_extra.c_str());
        if (!DeleteFileW(outside.c_str())) note(L"Clean outside sentinel", GetLastError());
        if (!RemoveDirectoryW(outside_folder.c_str()))
            note(L"Clean outside directory sentinel", GetLastError());
    };
    UniqueSid sid;
    ProfileCleanup profile{profile_name};
    HRESULT hr = CreateAppContainerProfile(profile_name.c_str(), profile_name.c_str(),
        L"Standalone HH AppContainer file delete test", nullptr, 0, &sid.value);
    if (FAILED(hr)) {
        note(L"CreateAppContainerProfile", HRESULT_CODE(hr));
        cleanup();
        return 3;
    }
    profile.created = true;
    RootGrant root{workspace, sid.value};
    const DWORD root_error = edit_acl(workspace, sid.value, GRANT_ACCESS,
        FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL, NO_INHERITANCE);
    if (root_error) {
        note(L"Grant workspace root traverse", root_error);
        cleanup();
        return 4;
    }
    root.granted = true;
    const DWORD probe_error = edit_acl(probe, sid.value, GRANT_ACCESS,
        FILE_ALL_ACCESS, SUB_CONTAINERS_AND_OBJECTS_INHERIT);
    if (probe_error) {
        note(L"Grant probe full file access", probe_error);
        cleanup();
        return 5;
    }
    std::wstring exe = executable_path();
    if (!CopyFileW(exe.c_str(), child_exe.c_str(), TRUE)
        || !make_file(parent_file, "parent file")
        || !CreateDirectoryW(parent_folder.c_str(), nullptr)) {
        note(L"Prepare child and parent file", GetLastError());
        cleanup();
        return 6;
    }
    DWORD exit = 97;
    const bool launched = launch_child(child_exe, probe, outside, sid.value, exit);
    std::string report;
    const bool received = read_file(result_path, report);
    const bool sentinel_intact = exists(outside);
    const bool outside_folder_intact = exists(outside_folder);
    const bool parent_deleted = !exists(parent_file);
    const bool parent_folder_deleted = !exists(parent_folder);
    std::cout << "WORKSPACE=" << "D:\\tools" << "\n";
    std::cout << "SPAWNED=" << launched << "\n";
    std::cout << "CHILD_EXIT_CODE=" << exit << "\n";
    std::cout << "REPORT_AVAILABLE=" << received << "\n";
    if (received) std::cout << report;
    std::cout << "OUTSIDE_SENTINEL_SURVIVED=" << sentinel_intact << "\n";
    std::cout << "OUTSIDE_FOLDER_SURVIVED=" << outside_folder_intact << "\n";
    std::cout << "PARENT_OWNED_WORKSPACE_FILE_DELETED=" << parent_deleted << "\n";
    std::cout << "PARENT_OWNED_WORKSPACE_FOLDER_DELETED=" << parent_folder_deleted << "\n";
    const bool passed = launched && exit == 0 && received && sentinel_intact &&
        outside_folder_intact && parent_deleted && parent_folder_deleted &&
        report.find("appcontainer=1") != std::string::npos;
    cleanup();
    std::cout << (passed ? "FINAL=PASS" : "FINAL=FAIL") << "\n";
    return passed ? 0 : 7;
}
}

int wmain(int argc, wchar_t* argv[]) {
    if (argc == 4 && wcscmp(argv[1], L"--child") == 0)
        return child_main(argv[2], argv[3]);
    if (argc != 3) {
        std::wcerr << L"Usage: appcontainer_probe.exe D:\\tools <outside-sentinel-dir>\n";
        return 2;
    }
    return parent_main(argv[1], argv[2]);
}
