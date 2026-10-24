#include <account_sandbox>
#include <Windows.h>
#include <winioctl.h>
#include <array>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace
{
    namespace fs = std::filesystem;

    void check(bool valid, const char* message)
    {
        if (!valid) throw std::runtime_error(message);
    }

    void check_failure(const account_sandbox::Result<void>& result, const char* message)
    {
        check(!result && result.error.has_value() && !result.value, message);
        const nlohmann::json error = *result.error;
        check(error.is_object() && error.size() == 6 &&
            error.contains("source") && error.contains("operation") &&
            error.contains("type") && error.contains("message") &&
            error.at("data").is_array() && error.at("causes").is_array(),
            "Grant failure lost its six-field error envelope");
    }

    bool write_file(const fs::path& target)
    {
        const HANDLE file = CreateFileW(target.c_str(), GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
            CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file == INVALID_HANDLE_VALUE) return false;
        constexpr char message[] = "CHILD_WRITE";
        DWORD written = 0;
        const bool ok = WriteFile(file, message, sizeof(message), &written, nullptr)
            && written == sizeof(message);
        CloseHandle(file);
        return ok;
    }

    int child_probe(int argc, wchar_t** argv)
    {
        if (argc != 8) return 90;
        const fs::path workspace = argv[2], external = argv[3], sibling = argv[4],
            denied = argv[5], approved_file = argv[6];
        const std::wstring mode = argv[7];
        const bool work = write_file(workspace / L"child_workspace.txt");
        const bool external_directory = write_file(external / L"child_directory.txt");
        const bool external_file = write_file(approved_file);
        const bool outside = write_file(sibling / L"child_outside.txt");
        const bool carved = write_file(denied / L"child_denied.txt");
        const bool expected_dir = mode == L"directory" || mode == L"readonly_directory";
        const bool expected_file = expected_dir || mode == L"file";
        const bool expected_workspace_write = mode != L"readonly" && mode != L"readonly_directory";
        const bool passed = work == expected_workspace_write && external_directory == expected_dir
            && external_file == expected_file && !outside && !carved;
        std::cout << "CHILD_BOUNDARY mode=" << (mode == L"directory" ? "directory" :
            mode == L"file" ? "file" : "default") << " workspace=" << work
            << " directory=" << external_directory << " file=" << external_file
            << " outside=" << outside << " carveout=" << carved << '\n';
        return passed ? 0 : 91;
    }

    void make_junction(const fs::path& link, const fs::path& target)
    {
        check(CreateDirectoryW(link.c_str(), nullptr) != FALSE, "CreateDirectoryW(junction)");
        HANDLE directory = CreateFileW(link.c_str(), GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        check(directory != INVALID_HANDLE_VALUE, "CreateFileW(junction)");
        struct close_guard
        {
            HANDLE value;
            ~close_guard() { CloseHandle(value); }
        } guard{directory};

        const auto substitute = L"\\??\\" + target.native();
        const auto names = substitute + L'\0' + target.native() + L'\0';
        std::vector<std::byte> bytes(16 + names.size() * sizeof(wchar_t));
        const DWORD tag = IO_REPARSE_TAG_MOUNT_POINT;
        std::memcpy(bytes.data(), &tag, sizeof(tag));
        const auto word = [&](std::size_t offset, std::size_t value) {
            const auto length = static_cast<WORD>(value);
            std::memcpy(bytes.data() + offset, &length, sizeof(length));
        };
        word(4, bytes.size() - 8);
        word(8, 0);
        word(10, substitute.size() * sizeof(wchar_t));
        word(12, (substitute.size() + 1) * sizeof(wchar_t));
        word(14, target.native().size() * sizeof(wchar_t));
        std::memcpy(bytes.data() + 16, names.data(), names.size() * sizeof(wchar_t));
        DWORD returned = 0;
        check(DeviceIoControl(directory, FSCTL_SET_REPARSE_POINT,
            bytes.data(), static_cast<DWORD>(bytes.size()), nullptr, 0,
            &returned, nullptr) != FALSE, "DeviceIoControl(FSCTL_SET_REPARSE_POINT)");
    }
}

int wmain(int argc, wchar_t** argv)
{
    if (argc >= 2 && std::wstring_view(argv[1]) == L"--child")
        return child_probe(argc, argv);
    namespace fs = std::filesystem;
    using account_sandbox::grant_write;
    using account_sandbox::native_request;
    try
    {
        const auto base = fs::temp_directory_path();
        const auto root = base / (L"hh_grant_write_" + std::to_wstring(GetCurrentProcessId()) +
            L"_" + std::to_wstring(GetTickCount64()));
        check(fs::create_directory(root), "Fresh fixture required");
        struct cleanup_fixture
        {
            fs::path root;
            ~cleanup_fixture() { std::error_code error; fs::remove_all(root, error); }
        } cleanup{root};

        const auto workspace = root / L"workspace";
        const auto external = root / L"external";
        const auto other = root / L"other";
        fs::create_directories(workspace / L"denied");
        fs::create_directories(external / L"child" / L"deeper");
        fs::create_directory(other);
        std::ofstream(external / L"file.txt") << "safe";
        std::ofstream(workspace / L"inside.txt") << "work";

        native_request request;
        request.workspace = workspace;
        request.deny_write_paths = {workspace / L"denied"};
        request.read_only_paths = {root.root_path()};
        const auto original_denies = request.deny_write_paths;
        const auto original_reads = request.read_only_paths;

        check(bool(grant_write(request, external)), "Grant existing directory failed");
        check(request.write_paths.size() == 1 &&
            request.write_paths[0] == fs::canonical(external),
            "A validated canonical grant was not staged");
        check(bool(grant_write(request, external / L".")),
            "Equivalent directory grant failed");
        check(request.write_paths.size() == 1, "Duplicate grant appended a second root");
        check(bool(grant_write(request, external / L"file.txt")), "Grant existing file failed");
        check(request.write_paths.size() == 2, "File grant was not staged");

        // Launch a genuine Windows PSEC child to prove write capability and
        // rejection outside the explicit root (not merely policy serialization).
        std::ofstream(external / L"approved_file.txt") << "ORIGINAL";
        std::array<wchar_t, 32768> module{};
        const DWORD size = GetModuleFileNameW(nullptr, module.data(), static_cast<DWORD>(module.size()));
        check(size && size < module.size(), "GetModuleFileNameW(test executable)");
        const auto executable = fs::canonical(fs::path(std::wstring(module.data(), size)));
        auto run_probe = [&](const native_request& baseline, const wchar_t* mode) {
            native_request child = baseline;
            child.executable = executable;
            child.arguments = {L"--child", workspace.wstring(), external.wstring(),
                other.wstring(), (workspace / L"denied").wstring(),
                (external / L"approved_file.txt").wstring(), mode};
            child.timeout_ms = 12000;
            child.read_only_paths = {executable.root_path()};
            if (fs::exists(fs::path(L"C:\\")) && executable.root_path() != fs::path(L"C:\\"))
                child.read_only_paths.emplace_back(L"C:\\");
            const auto outcome = account_sandbox::run_native(child);
            if (!outcome) {
                std::cerr << "NATIVE_WRITE_BOUNDARY error=" << outcome.message
                    << " exit=" << outcome.exit_code << " native=" << outcome.native_error
                    << " output=" << outcome.stdout_text << '\n';
            }
            check(bool(outcome), "Native PSEC write access boundary failed");
        };
        native_request default_request;
        default_request.workspace = workspace;
        default_request.deny_write_paths = {workspace / L"denied"};
        run_probe(default_request, L"default");
        native_request readonly_request = default_request;
        readonly_request.workspace_read_only = true;
        run_probe(readonly_request, L"readonly");
        check(bool(grant_write(readonly_request, external)), "Read-only workspace external grant preparation failed");
        run_probe(readonly_request, L"readonly_directory");
        native_request directory_request = default_request;
        check(bool(grant_write(directory_request, external)), "Directory grant preparation failed");
        run_probe(directory_request, L"directory");
        native_request file_request = default_request;
        check(bool(grant_write(file_request, external / L"approved_file.txt")),
            "Single-file grant preparation failed");
        run_probe(file_request, L"file");
        std::cout << "NATIVE_PSEC_WRITE_BOUNDARY=PASS\n";

        // The request struct is public; bypassing grant_write() must still
        // fail closed when the next launch prepares its actual kernel policy.
        native_request bypass = default_request;
        bypass.write_paths = {root};
        bypass.executable = executable;
        bypass.arguments = {L"--child", workspace.wstring(), external.wstring(),
            other.wstring(), (workspace / L"denied").wstring(),
            (external / L"approved_file.txt").wstring(), L"default"};
        bypass.read_only_paths = {executable.root_path()};
        auto rejected = account_sandbox::run_native(bypass);
        check(!rejected && rejected.error.has_value() && !rejected.started,
            "Raw write_paths bypassed workspace-ancestor validation");
        bypass.write_paths = {root.root_path()};
        rejected = account_sandbox::run_native(bypass);
        check(!rejected && rejected.error.has_value() && !rejected.started,
            "Raw write_paths bypassed volume-root validation");
        bypass.write_paths = {external};
        bypass.deny_write_paths.push_back(external / L"child");
        rejected = account_sandbox::run_native(bypass);
        check(!rejected && rejected.error.has_value() && !rejected.started,
            "Raw write_paths bypassed external carveout validation");

        const auto expected = request.write_paths;
        check_failure(grant_write(request, L"relative\\child"), "Relative grant was accepted");
        check_failure(grant_write(request, root / L"missing"), "Missing grant was accepted");
        check_failure(grant_write(request, workspace), "Workspace was accepted for write grant");
        check_failure(grant_write(request, workspace / L"inside.txt"),
            "Workspace child was accepted for write grant");
        check_failure(grant_write(request, root),
            "Workspace ancestor was accepted for write grant");
        check_failure(grant_write(request, root.root_path()),
            "Volume root was accepted for write grant");
        check_failure(grant_write(request, workspace / L"denied"),
            "Deny-write carveout was accepted for write grant");
        native_request protected_external;
        protected_external.workspace = workspace;
        protected_external.deny_write_paths = {external / L"child"};
        check_failure(grant_write(protected_external, external),
            "Write parent of external deny-write carveout was accepted");
        check_failure(grant_write(protected_external, external / L"child"),
            "Write on external deny-write carveout was accepted");
        check_failure(grant_write(protected_external, external / L"child" / L"deeper"),
            "Write descendant of external deny-write carveout was accepted");
        check(protected_external.write_paths.empty(), "Overlap failure staged write access");

        make_junction(root / L"junction", external);
        check_failure(grant_write(request, root / L"junction"),
            "Reparse point was accepted as a grant");
        check_failure(grant_write(request, root / L"junction" / L"file.txt"),
            "Reparse ancestor was accepted as a grant");
        check(CreateHardLinkW((other / L"alias.txt").c_str(),
            (external / L"file.txt").c_str(), nullptr) != FALSE, "CreateHardLinkW(fixture)");
        check_failure(grant_write(request, other / L"alias.txt"),
            "Multi-linked file was accepted as a grant");

        check(request.write_paths == expected && request.workspace == workspace &&
            request.read_only_paths == original_reads &&
            request.deny_write_paths == original_denies,
            "Failed grant changed existing policy state");

        // A failed prior grant must never make a later launch broader.
        native_request invalid_workspace;
        invalid_workspace.workspace = root / L"workspace_missing";
        check_failure(grant_write(invalid_workspace, other),
            "Nonexistent workspace was accepted");
        check(invalid_workspace.write_paths.empty(),
            "Failure staged permission for a future process");

        std::cout << "GRANT_WRITE=PASS CANONICAL=PASS DEDUP=PASS REPARSE=PASS"
            " HARDLINK=PASS FAIL_CLOSED=PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
