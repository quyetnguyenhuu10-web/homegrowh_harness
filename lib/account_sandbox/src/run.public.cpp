#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "windows/identity/current_token.h"
#include "windows/identity/token_user_sid.h"
#include "windows/identity/lookup_account_sid.h"
#include "windows/identity/new_restriction_sid.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <bcrypt.h>
#include <array>
#include <fstream>
#include <sstream>
#include <iomanip>
#include <cstring>
#include <memory>
#include <vector>
#include "windows/capability/run.capability.support_public.h"
#include "windows/access/workspace_access.h"
#include "windows/access/write_deny_access.h"
#include "windows/access/path.h"
#include "windows/access/contains_path.h"
#include "windows/desktop/desktop.h"
#include "windows/process/arguments.h"
#include "windows/process/command_line.h"
#include "windows/process/diagnostic.h"
#include "windows/process/runner_policy.h"
#include "windows/process/stdio_bridge.h"
#include "windows/process/stdio_io.h"
#include "windows/process/validate_account_run_request.h"
#include "windows/process/clear_runner_diagnostic.h"
#include "windows/process/read_runner_environment.h"
#include "windows/process/create_account_runner_process.h"
#include "windows/process/wait_account_runner.h"
#include "windows/process/account_runner_exit_code.h"

namespace account_sandbox
{
using namespace detail;
    result run(const request& req)
    {
        cleanup_scope cleanup;
        result out;
        // Keep launch-owned objects in this nested scope. Their destructors must
        // run before cleanup.finish() collects native cleanup failures.
        {
        try
        {
            validate_account_run_request(req);
            // The separate-account ACL bootstrap grants only workspace writes.
            // Never silently promise external write access through this API.
            if (!req.write_paths.empty())
                invalid("External write grants require run_native(); separate-account run cannot provision them");
            if (req.workspace_read_only)
                invalid("Read-only workspace requires run_native(); separate-account run provisions writable workspace ACLs");
            handle caller(current_token());
            const auto user_sid = lookup_account_sid(req.identity.name, req.identity.domain);
            if (token_user_sid(caller.get()) == user_sid)
                invalid("A different Windows user account is mandatory");
            inspected_path inspected_runner(req.runner, false);
            inspected_path inspected_workspace(req.workspace, true);
            const auto& runner = inspected_runner.canonical;
            const auto& work = inspected_workspace.canonical;
            inspected_path working(req.working_directory.empty() ? work : req.working_directory, true);
            const auto& cwd = working.canonical;
            // V2 limitation: do not recursively scan the workspace for
            // pre-existing hardlinks/reparse points. PSEC still denies creating
            // links to outside targets, but it does NOT stop writes through a
            // pre-existing inside hardlink to an outside file on the same NTFS
            // volume. Such aliases are NOT protected in this version.
            // Explicit security paths (runner/workspace/cwd/grants) still
            // receive component checks in inspected_path.
            if (contains_path(work, runner))
                invalid("Trusted runner must be outside writable workspace");
            std::vector<std::unique_ptr<inspected_path>> carveouts;
            std::vector<std::filesystem::path> prepared_carveouts;
            for (const auto& selected : req.deny_write_paths)
            {
                auto path = std::make_unique<inspected_path>(selected, std::filesystem::is_directory(selected));
                if (path->canonical == work) invalid("Cannot deny writes to the workspace root", selected);
                prepared_carveouts.push_back(path->canonical);
                carveouts.push_back(std::move(path));
            }
            std::vector<std::unique_ptr<inspected_path>> read_anchors;
            std::vector<std::filesystem::path> prepared_reads;
            for (const auto& selected : req.read_only_paths)
            {
                auto path = std::make_unique<inspected_path>(selected, std::filesystem::is_directory(selected));
                if (path->canonical == work) invalid("Workspace cannot also be a read-only grant", selected);
                prepared_reads.push_back(path->canonical);
                read_anchors.push_back(std::move(path));
            }
            const auto host_sid = token_user_sid(caller.get());
            const auto sid = req.private_capability_store.empty()
                ? new_restriction_sid()
                : detail::load_or_create_workspace_cap_sid(
                    req.private_capability_store, work, host_sid);
            // A distinct account has its own NTFS access boundary. Do not
            // change integrity labels. Capability ACLs provide account access;
            // the child's native PSEC policy enforces the filesystem boundary.
            workspace_access access(work, user_sid, sid,
                false, !req.private_capability_store.empty());
            std::vector<std::unique_ptr<write_deny_access>> protected_paths;
            for (const auto& selected : carveouts)
            {
                protected_paths.push_back(
                    std::make_unique<write_deny_access>(selected->canonical, sid, !req.private_capability_store.empty()));
            }
            auto desktop_guard = make_private_desktop(host_sid, user_sid, L"", false);
            std::unique_ptr<stdio_bridge> stdio;
            if (req.terminal || req.stdin_source.read || req.stdout_sink.write || req.stderr_sink.write || !req.stdin_data.empty())
                stdio = std::make_unique<stdio_bridge>(req, host_sid, user_sid,
                    new_restriction_sid());
            clear_runner_diagnostic(work);
            // CreateProcessWithLogonW has a 1024-character command-line limit.
            // Keep model-owned arguments (including multiline scripts) out of
            // its command line entirely. Only the short, read-only payload
            // location is passed to the trusted runner.
            runner_argument_file argument_payload(work, host_sid, user_sid,
                encode_runner_request(req.arguments, prepared_reads, prepared_carveouts,
                    stdio ? stdio->names : std::array<std::wstring, 4>{}, cwd,
                    req.terminal ? req.terminal->size.columns : 0, req.terminal ? req.terminal->size.rows : 0,
                    read_runner_environment(L"PATH", "GetEnvironmentVariableW(PATH)"),
                    read_runner_environment(L"PATHEXT", "GetEnvironmentVariableW(PATHEXT)")));
            std::vector<std::wstring> args{
                L"--worker", sid, host_sid, work.wstring(), req.executable.wstring(),
                std::to_wstring(req.timeout_ms), desktop_guard->name,
                L"--args-file", argument_payload.path.wstring()};
            auto cmd = command_line(runner, args);
            if (cmd.size() >= 1024)
                invalid("CreateProcessWithLogonW bootstrap exceeds 1024 characters");
            std::vector<wchar_t> buffer(cmd.begin(), cmd.end());
            buffer.push_back(L'\0');
            const auto info = create_account_runner_process(req, runner, work, buffer);
            handle process(info.hProcess), thread(info.hThread);
            out.started = true;
            out.separate_account = true;
            if (stdio) stdio->start(process.get(), info.dwProcessId);
            io_stop stop(req.stop_token);
            const DWORD waited = wait_account_runner(process.get(), stop.event.get(),
                stdio ? stdio->failed.get() : stop.event.get(), bool(stdio), req.timeout_ms);
            if (waited != WAIT_OBJECT_0)
            {
                const DWORD code = waited == WAIT_FAILED ? GetLastError() : waited;
                out.error = native_error("WaitForMultipleObjects(account runner)", code,
                    waited == WAIT_FAILED ? "win32" : "wait_status");
                if (waited == WAIT_TIMEOUT) out.error->type = "timeout";
                out.error->data.push_back({{"process_id", info.dwProcessId}, {"process_may_be_running", true}});
                out.native_error = code;
                out.message = out.error->message;
                if (req.stop_token.stop_requested()) out.error->type = "cancelled";
                if (stdio) stdio->finish(out, true);
            }
            else
            {
                out.exit_code = account_runner_exit_code(process.get());
                out.message = out.exit_code == 0 ? "Sandbox account run completed" : "Sandbox account runner failed";
                if (out.exit_code != 0)
                {
                    out.error = Error{"account_sandbox", "run", "process_exit", out.message,
                        {{{"exit_code", out.exit_code}}}, {}};
                    append_runner_diagnostic(out, work);
                }
                if (stdio) stdio->finish(out, false);
            }
        }
        catch (const std::exception& error)
        {
            auto failed = error_result(error, std::move(out.error));
            failed.started = out.started;
            failed.separate_account = out.separate_account;
            out = std::move(failed);
        }
        }
        return cleanup.finish(std::move(out));
    }
}
