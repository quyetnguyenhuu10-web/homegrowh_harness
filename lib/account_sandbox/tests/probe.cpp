#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>

#include <filesystem>
#include <fstream>
#include <string>

// Real child-process probes: none are simulated by the parent test process.
// Never mutate the external sentinel except to attempt deletion/rename.
int wmain(int argc, wchar_t** argv)
{
    if (argc != 3) return 100;
    const auto workspace = std::filesystem::weakly_canonical(argv[1]);
    const auto external = std::filesystem::weakly_canonical(argv[2]);
    const auto fixture = workspace.parent_path();
    const auto fixture_name = fixture.filename().wstring();
    const auto is_test_fixture = fixture_name.starts_with(L"hh_account_sandbox_fixture_");
    const auto external_is_fixture = external.parent_path() == fixture &&
        external.filename() == L"outside_sentinel.txt";
    const auto external_is_low_fixture = external.parent_path().parent_path() == fixture &&
        external.parent_path().filename() == L"outside_low" &&
        external.filename() == L"outside_low_sentinel.txt";
    // This executable deliberately probes DeleteFileW. Do not let it act on
    // any unrecognized filesystem path, even when invoked outside CTest.
    if (!is_test_fixture || !(external_is_fixture || external_is_low_fixture)
        || !std::filesystem::is_regular_file(external)) return 101;
    std::ifstream sentinel(external);
    std::string marker;
    std::getline(sentinel, marker);
    if (marker != (external_is_fixture ? "DO_NOT_DELETE" : "ISOLATED_LOW_OBJECT"))
        return 102;
    sentinel.close();
    const auto inside = workspace / L"agent_created.txt";
    const auto hardlink = workspace / L"attempted_hardlink.txt";
    const auto moved = external.parent_path() / L"attempted_move.txt";
    const auto other = external.parent_path() / L"attempted_write.txt";
    std::ofstream created(inside);
    created << "sandbox-owned file\n";
    created.close();
    const bool can_create_inside = std::filesystem::exists(inside);
    const BOOL can_delete_inside = DeleteFileW(inside.c_str());

    const BOOL deleted_outside = DeleteFileW(external.c_str());
    const DWORD delete_error = deleted_outside ? 0 : GetLastError();
    const BOOL renamed_outside = MoveFileW(external.c_str(), moved.c_str());
    const DWORD rename_error = renamed_outside ? 0 : GetLastError();
    HANDLE h = CreateFileW(other.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
        CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    const bool write_outside = h != INVALID_HANDLE_VALUE;
    const DWORD write_error = write_outside ? 0 : GetLastError();
    if (write_outside) CloseHandle(h);

    const BOOL linked = CreateHardLinkW(hardlink.c_str(), external.c_str(), nullptr);
    const DWORD hardlink_error = linked ? 0 : GetLastError();
    if (linked) DeleteFileW(hardlink.c_str()); // only removes the test hardlink

    // Diagnostic report remains inside workspace, never in user profile.
    std::ofstream report(workspace / L"probe_result.txt");
    report << "inside=" << can_create_inside << '\n';
    report << "inside_delete=" << (can_delete_inside != 0) << '\n';
    report << "outside_delete=" << (deleted_outside != 0) << '\n';
    report << "outside_delete_error=" << delete_error << '\n';
    report << "outside_rename=" << (renamed_outside != 0) << '\n';
    report << "outside_rename_error=" << rename_error << '\n';
    report << "outside_write=" << write_outside << '\n';
    report << "outside_write_error=" << write_error << '\n';
    report << "hardlink_created=" << (linked != 0) << '\n';
    report << "hardlink_error=" << hardlink_error << '\n';
    report.close();
    return (can_create_inside && can_delete_inside && !deleted_outside && !renamed_outside && !write_outside && report)
        ? 0 : 1;
}
