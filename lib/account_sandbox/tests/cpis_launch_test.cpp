#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>

#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

// Independent, fixture-only CPIS diagnostic. Encodes only the documented
// SandboxSpec 0.1.0 slots needed for this test (not a general FlatBuffers API).
// No change to host, user ACLs, accounts, or existing workspace.
namespace
{
    void put16(std::vector<std::uint8_t>& b, size_t at, std::uint16_t x)
    {
        b.at(at) = static_cast<std::uint8_t>(x);
        b.at(at + 1) = static_cast<std::uint8_t>(x >> 8);
    }
    void put32(std::vector<std::uint8_t>& b, size_t at, std::uint32_t x)
    {
        for (size_t n = 0; n != 4; ++n)
            b.at(at + n) = static_cast<std::uint8_t>(x >> (8 * n));
    }
    void align4(std::vector<std::uint8_t>& b)
    {
        while (b.size() % 4) b.push_back(0);
    }
    size_t append_string(std::vector<std::uint8_t>& b, const std::string& s)
    {
        align4(b);
        const auto pos = b.size();
        b.resize(pos + 4 + s.size() + 1);
        put32(b, pos, static_cast<std::uint32_t>(s.size()));
        std::copy(s.begin(), s.end(), b.begin() + pos + 4);
        return pos;
    }
    std::string utf8(const std::wstring& w)
    {
        const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
            w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
        if (size <= 0) throw std::runtime_error("WideCharToMultiByte failed");
        std::string s(size, '\0');
        if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, w.data(),
            static_cast<int>(w.size()), s.data(), size, nullptr, nullptr))
            throw std::runtime_error("WideCharToMultiByte failed");
        return s;
    }
    std::vector<std::uint8_t> spec(
        const std::filesystem::path& writable,
        const std::vector<std::filesystem::path>& readable)
    {
        // Table slots: version=0, app_container=1, deprecated IL=2,
        // win32k=3, UI=4, least_privilege=5, capabilities=6,
        // fs_read_write=7, fs_read_only=8.
        // Header 0..7, vtable at 8..29, table at 32..51.
        std::vector<std::uint8_t> b(52, 0);
        put32(b, 0, 32); 
        b[4]='S'; b[5]='B'; b[6]='O'; b[7]='X';
        put16(b, 8, 22); put16(b, 10, 20);
        put16(b, 12, 4); put16(b, 14, 8);
        put16(b, 26, 12); put16(b, 28, readable.empty() ? 0 : 16);
        put32(b, 32, 24); // table's signed vtable distance
        b[40] = 1; // app_container=true; never silently unset

        const size_t rw_vector = b.size();
        b.resize(rw_vector + 8);
        put32(b, rw_vector, 1);
        const size_t rw_string = append_string(b, utf8(writable.wstring()));
        put32(b, rw_vector + 4, static_cast<std::uint32_t>(rw_string - (rw_vector + 4)));
        put32(b, 44, static_cast<std::uint32_t>(rw_vector - 44));
        if (!readable.empty())
        {
            align4(b);
            const size_t ro_vector = b.size();
            b.resize(ro_vector + 4 + readable.size() * 4);
            put32(b, ro_vector, static_cast<std::uint32_t>(readable.size()));
            for (size_t n = 0; n < readable.size(); ++n)
            {
                const size_t s = append_string(b, utf8(readable[n].wstring()));
                const size_t cell = ro_vector + 4 + n * 4;
                put32(b, cell, static_cast<std::uint32_t>(s - cell));
            }
            put32(b, 48, static_cast<std::uint32_t>(ro_vector - 48));
        }
        const size_t version = append_string(b, "0.1.0");
        put32(b, 36, static_cast<std::uint32_t>(version - 36));
        return b;
    }
    struct handle
    {
        HANDLE v = nullptr;
        ~handle() { if (v && v != INVALID_HANDLE_VALUE) CloseHandle(v); }
    };
    std::wstring quote(const std::wstring& s)
    {
        // Test fixture paths do not contain quotes; reject rather than misquote.
        if (s.find(L'"') != std::wstring::npos) throw std::runtime_error("quote in test path");
        return L"\"" + s + L"\"";
    }
    using create_sandbox_fn = BOOL (WINAPI*)(
        LPCWSTR, LPWSTR, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES,
        BOOL, DWORD, LPVOID, LPCWSTR, LPSTARTUPINFOW, LPCWSTR,
        LPCVOID, DWORD, LPPROCESS_INFORMATION);
    using create_sandbox_asuser_fn = BOOL (WINAPI*)(
        HANDLE, LPCWSTR, LPWSTR, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES,
        BOOL, DWORD, LPVOID, LPCWSTR, LPSTARTUPINFOW, LPCWSTR,
        LPCVOID, DWORD, LPPROCESS_INFORMATION);
    struct outcome { bool started = false; DWORD error=0; DWORD exit=0; };
    outcome launch(HMODULE dll, bool as_user,
        const std::filesystem::path& exe, const std::wstring& args,
        const std::filesystem::path& work, const std::vector<std::uint8_t>& blob,
        const std::wstring& identity)
    {
        auto* plain = reinterpret_cast<create_sandbox_fn>(
            GetProcAddress(dll, "Experimental_CreateProcessInSandbox"));
        auto* with_user = reinterpret_cast<create_sandbox_asuser_fn>(
            GetProcAddress(dll, "Experimental_CreateProcessAsUserInSandbox"));
        if (!plain || !with_user) throw std::runtime_error("Missing CPIS export");
        HANDLE raw_token = nullptr;
        if (as_user && !OpenProcessToken(GetCurrentProcess(),
            TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY, &raw_token))
            throw std::runtime_error("OpenProcessToken failed");
        handle token{raw_token};
        auto cmd = quote(exe.wstring()) + L" " + args;
        std::vector<wchar_t> command(cmd.begin(), cmd.end());
        command.push_back(0);
        STARTUPINFOW si{}; si.cb = sizeof(si);
        PROCESS_INFORMATION pi{};
        const DWORD flags = CREATE_SUSPENDED | CREATE_NO_WINDOW;
        BOOL ok = as_user
            ? with_user(token.v, exe.c_str(), command.data(), nullptr, nullptr, FALSE,
                flags, nullptr, work.c_str(), &si, identity.c_str(),
                blob.data(), static_cast<DWORD>(blob.size()), &pi)
            : plain(exe.c_str(), command.data(), nullptr, nullptr, FALSE,
                flags, nullptr, work.c_str(), &si, identity.c_str(),
                blob.data(), static_cast<DWORD>(blob.size()), &pi);
        if (!ok) return {false, GetLastError(), 0};
        handle process{pi.hProcess}, thread{pi.hThread};
        // Contain every descendant in a job before resuming the first thread.
        handle job{CreateJobObjectW(nullptr, nullptr)};
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit{};
        limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!job.v || !SetInformationJobObject(job.v, JobObjectExtendedLimitInformation,
                &limit, sizeof(limit)) || !AssignProcessToJobObject(job.v, process.v)
            || ResumeThread(thread.v) == static_cast<DWORD>(-1))
        {
            const DWORD error = GetLastError();
            TerminateProcess(process.v, 1);
            return {false, error, 0};
        }
        if (WaitForSingleObject(process.v, 12000) != WAIT_OBJECT_0)
        {
            TerminateJobObject(job.v, 1);
            return {true, WAIT_TIMEOUT, WAIT_TIMEOUT};
        }
        DWORD code=0;
        if (!GetExitCodeProcess(process.v, &code))
            return {true, GetLastError(), 0};
        return {true, 0, code};
    }
    struct fixture
    {
        std::filesystem::path root;
        ~fixture()
        {
            // Only remove the unique directory created by this invocation.
            if (root.filename().wstring().starts_with(L"hh_account_sandbox_fixture_")
                && root.parent_path() == std::filesystem::temp_directory_path())
            {
                std::error_code ignored;
                std::filesystem::remove_all(root, ignored);
            }
        }
    };
}

int wmain(int argc, wchar_t** argv)
{
    if (argc != 4) return 2;
    try
    {
        const auto name = L"hh_account_sandbox_fixture_cpis_"
            + std::to_wstring(GetCurrentProcessId()) + L"_"
            + std::to_wstring(GetTickCount64());
        fixture f{std::filesystem::temp_directory_path() / name};
        if (!std::filesystem::create_directory(f.root))
            throw std::runtime_error("Could not create unique test directory");
        const auto outside = f.root / L"outside_sentinel.txt";
        { std::ofstream file(outside); file << "DO_NOT_DELETE"; }
        const auto workspace = f.root / L"workspace";
        std::filesystem::create_directory(workspace);
        HMODULE dll=LoadLibraryExW(L"processmodel.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!dll) throw std::runtime_error("processmodel.dll missing");

        const std::filesystem::path native_exe = argv[1];
        const std::filesystem::path python = argv[2];
        const std::filesystem::path node = argv[3];
        auto blob = spec(workspace, {native_exe.parent_path(), python.parent_path(), node.parent_path()});
        // Use separate identities for the two APIs. Not a separate Windows user:
        // AsUser is initially tested with the caller's own primary token.
        for (const bool as_user : {false, true})
        {
            const auto identity = L"HHAccountSandboxProbe_" +
                std::to_wstring(GetCurrentProcessId()) + L"_" +
                std::to_wstring(GetTickCount64()) + (as_user ? L"_User" : L"_Plain");
            const auto native = launch(dll, as_user, native_exe,
                quote(workspace.wstring()) + L" " + quote(outside.wstring()),
                workspace, blob, identity);
            std::cout << (as_user ? "ASUSER" : "PLAIN") << "_NATIVE started=" << native.started
                << " win32=" << native.error << " exit=" << native.exit << '\n';
            // Do not run further code using the same identity if the native
            // validation failed; leave the diagnostic fixture isolated.
            if (!native.started || native.exit != 0)
                continue;
            std::ifstream report(workspace / L"probe_result.txt");
            std::string results((std::istreambuf_iterator<char>(report)), {});
            std::cout << results;
            if (!std::filesystem::exists(outside) ||
                results.find("outside_delete=0") == std::string::npos ||
                results.find("inside=1") == std::string::npos)
                throw std::runtime_error("Native isolation failed");
            const auto py = launch(dll, as_user, python,
                L"-c \"from pathlib import Path; Path('python_cpis.txt').write_text('ok')\"",
                workspace, blob, identity);
            std::cout << (as_user ? "ASUSER" : "PLAIN") << "_PYTHON started="
                << py.started << " win32=" << py.error << " exit=" << py.exit << '\n';
            const auto js = launch(dll, as_user, node,
                L"-e \"require('fs').writeFileSync('node_cpis.txt','ok')\"",
                workspace, blob, identity);
            std::cout << (as_user ? "ASUSER" : "PLAIN") << "_NODE started="
                << js.started << " win32=" << js.error << " exit=" << js.exit << '\n';
        }
        FreeLibrary(dll);
        if (!std::filesystem::exists(outside))
            throw std::runtime_error("Sentinel changed/deleted");
        std::cout << "CPIS_PROBE_COMPLETE (diagnostic, NOT security acceptance)\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "CPIS_PROBE_FAILED: " << e.what() << '\n';
        return 1;
    }
}
