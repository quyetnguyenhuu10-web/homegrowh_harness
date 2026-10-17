#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include <memory>
#include <vector>
#include "windows/access/path.h"
#include "windows/policy/specification.h"
#include "windows/policy/native_policy.h"
#include "windows/process/environment.h"
#include "windows/process/command_line.h"
#include "windows/process/error_mode.h"
#include "windows/process/startup.h"
#include "windows/process/stdio_io.h"
#include "windows/process/create_psec_process.h"
#include "windows/process/wait_psec_process.h"
#include "windows/process/psec_process_exit_code.h"

namespace account_sandbox
{
using namespace detail;
    namespace testing
    {
        result native_filesystem_probe(const std::filesystem::path& workspace,
            const std::filesystem::path& executable, const std::vector<std::wstring>& arguments,
            const std::vector<std::filesystem::path>& read_only_paths,
            const std::vector<std::filesystem::path>& deny_write_paths, std::uint32_t timeout_ms)
        {
            cleanup_scope cleanup;
            result output;
            {
                try
                {
                    inspected_path inspected(workspace, true, inspection_scope::components);
                    const auto& work = inspected.canonical;
                    if (work.empty() || !work.is_absolute() || work == work.root_path())
                        invalid("Native writable workspace must be an absolute directory below the volume root", work);
                    std::vector<std::unique_ptr<inspected_path>> pinned_paths;
                    std::vector<std::filesystem::path> reads;
                    for (const auto& selected : read_only_paths)
                    {
                        if (!selected.is_absolute()) invalid("Read-only grants must be absolute", selected);
                        auto pinned = std::make_unique<inspected_path>(selected, std::filesystem::is_directory(selected),
                            inspection_scope::components);
                        if (pinned->canonical == work) invalid("Workspace cannot also be a read-only grant", selected);
                        reads.push_back(pinned->canonical);
                        pinned_paths.push_back(std::move(pinned));
                    }
                    for (const auto& selected : deny_write_paths)
                    {
                        if (!selected.is_absolute()) invalid("Read-only carveouts must be absolute", selected);
                        auto pinned = std::make_unique<inspected_path>(selected, std::filesystem::is_directory(selected),
                            inspection_scope::components);
                        const auto canonical = pinned->canonical;
                        if (canonical == work) invalid("Cannot deny writes to the workspace root", selected);
                        reads.push_back(canonical);
                        pinned_paths.push_back(std::move(pinned));
                    }
                    const auto specification = filesystem_specification(work, reads, network_access::none);
                    security_environment policy(specification, work);
                    auto environment = child_environment(work);
                    auto command = command_line(executable, arguments);
                    std::vector<wchar_t> mutable_command(command.begin(), command.end());
                    mutable_command.push_back(L'\0');
                    SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
                    handle input(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                        &security, OPEN_EXISTING, 0, nullptr));
                    if (!input) fail("CreateFileW(NUL)");
                    const auto capture_path = work / L"sandbox_output.txt";
                    handle capture(CreateFileW(capture_path.c_str(), GENERIC_WRITE,
                        FILE_SHARE_READ | FILE_SHARE_WRITE, &security, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
                    if (!capture) fail("CreateFileW(sandbox_output.txt)", capture_path);
                    handle job(CreateJobObjectW(nullptr, nullptr));
                    if (!job) fail("CreateJobObjectW");
                    STARTUPINFOW basic{};
                    basic.cb = sizeof(basic);
                    basic.dwFlags = STARTF_USESTDHANDLES;
                    basic.hStdInput = input.get();
                    basic.hStdOutput = capture.get();
                    basic.hStdError = capture.get();
                    process_startup startup(basic, job.get(), policy.get(), {input.get(), capture.get()});
                    PROCESS_INFORMATION info{};
                    {
                        child_error_mode dialogs;
                        info = create_psec_process(executable, mutable_command.data(),
                            CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                            true, environment.data(), work, startup.info);
                    }
                    handle process(info.hProcess), thread(info.hThread);
                    output.started = true;
                    io_stop stop({});
                    const DWORD waited = wait_psec_process(process.get(), stop.event.get(), nullptr, timeout_ms);
                    if (waited != WAIT_OBJECT_0)
                    {
                        const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
                        output.native_error = code;
                        output.error = native_error("WaitForMultipleObjects(PSEC child)", code,
                            waited == WAIT_FAILED ? "win32" : "wait_status");
                        if (waited == WAIT_TIMEOUT) output.error->type = "timeout";
                        output.error->data.push_back({{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
                        output.message = output.error->message;
                    }
                    else
                    {
                        output.exit_code = psec_process_exit_code(process.get());
                        output.message = "Native filesystem process completed";
                        if (output.exit_code)
                        {
                            output.error = Error{"account_sandbox", "process", "process_exit", "Child exited nonzero",
                                {{{"exit_code", output.exit_code}}}, {}};
                            output.message = output.error->message;
                        }
                    }
                }
                catch (const std::exception& error)
                {
                    auto failed = error_result(error, std::move(output.error));
                    failed.started = output.started;
                    output = std::move(failed);
                }
            }
            return cleanup.finish(std::move(output));
        }
    }
}
