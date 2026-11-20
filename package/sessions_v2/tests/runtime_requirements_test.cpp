#include <session/runtime_requirements.h>
#include <tool/process_request.h>
#include <error/error.shared_leaf.h>
#include <fstream>
#include <iostream>
#include <chrono>
#include <Windows.h>
namespace fs = std::filesystem;
using sessions_v2::detail::load_runtime_requirements;
void require(bool ok, const char* message) { if (!ok) throw std::runtime_error(message); }
int main()
{
    const auto dir = fs::temp_directory_path() / ("hh-runtimev2-" +
        std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    struct cleanup { fs::path path; ~cleanup() { std::error_code code; fs::remove_all(path, code); } } owned{dir};
    try
    {
        fs::create_directory(dir);
        std::ofstream(dir / "worker.exe") << "fixture";
        const auto file = dir / "runtimev2.toml";
        const auto root = dir.root_path().generic_string();
        const std::string tail = "\n[runtime]\ntool_runtime_executable={path='worker.exe'}\n";
        const auto write = [&](const std::string& head, const std::string& suffix = "",
            const std::string& runtime_section = "") {
            std::ofstream out(file); out << head << (runtime_section.empty() ? tail : runtime_section) << suffix; out.close();
            require(bool(out), "Cannot write fixture");
        };
        const auto roots = "version=2\n[permissions]\nread_execute_roots=['" + root + "']\n";
        const auto head = roots + "network_access=['none','internet_client']\n";
        write(head);
        const auto policy = load_runtime_requirements(file);
        require(policy.read_execute_roots.size() == 1 && policy.read_execute_roots[0] == dir.root_path(),
            "Root policy was inferred from artifact paths");
        require(policy.tool_runtime_executable == dir / "worker.exe", "Relative artifact path did not resolve");
        require(policy.tool_runtime_arguments.empty(), "Legacy path-only executable unexpectedly gained arguments");
        require(policy.network == account_sandbox::network_access::none,
            "TOML allow-list must never select active network access");
        require(!policy.host_loopback,
            "Native host loopback must default deny independently of Internet");
        require(policy.allowed_network_access.size() == 2
            && policy.allowed_network_access[0] == account_sandbox::network_access::none
            && policy.allowed_network_access[1] == account_sandbox::network_access::internet_client,
            "Network allow-list was not parsed");
        auto internet = policy;
        internet.network = account_sandbox::network_access::internet_client;
        const auto enabled_request = sessions_v2::detail::process_request(
            dir, internet, internet.tool_runtime_executable, dir, {}, {},
            &account_sandbox::configure_filesystem_permissions);
        require(enabled_request.network == account_sandbox::network_access::internet_client,
            "Internet permission was not propagated to the PSEC native request");
        require(!enabled_request.host_loopback,
            "Internet capability unexpectedly granted host loopback");
        const auto blocked = load_runtime_requirements(file);
        const auto blocked_request = sessions_v2::detail::process_request(
            dir, blocked, blocked.tool_runtime_executable, dir, {}, {},
            &account_sandbox::configure_filesystem_permissions);
        require(blocked_request.network == account_sandbox::network_access::none,
            "Network deny was not propagated to the PSEC native request");
        auto local_only = blocked;
        local_only.host_loopback = true;
        const auto local_request = sessions_v2::detail::process_request(
            dir, local_only, local_only.tool_runtime_executable, dir, {}, {},
            &account_sandbox::configure_filesystem_permissions);
        require(local_request.network == account_sandbox::network_access::none
            && local_request.host_loopback,
            "Host loopback permission was incorrectly tied to internet_client");
        require(internet.network == account_sandbox::network_access::internet_client,
            "Changing another Session snapshot mutated the original network permission");
        std::ofstream(dir / "tool_runtime.exe") << "legacy-fixture";
        std::ofstream(dir / "homegrowth_harness.exe") << "combined-fixture";
        write(head, "", "\n[runtime]\ntool_runtime_executable={path='tool_runtime.exe'}\n");
        const auto migrated = load_runtime_requirements(file);
        require(migrated.tool_runtime_executable == dir / "homegrowth_harness.exe"
            && migrated.tool_runtime_arguments == std::vector<std::string>({"--", "tool_runtime"}),
            "Legacy V2 tool worker did not prefer the sibling multi-call executable");
        require(migrated.terminal_runtime.path == migrated.tool_runtime_executable
            && migrated.terminal_runtime.arguments == std::vector<std::string>({"--", "terminal_runtime_v2"}),
            "Terminal daemon was not routed to independent multi-call role");
        require(migrated.terminal_launcher_executable == migrated.tool_runtime_executable,
            "ConPTY launcher did not select the private multi-call entrypoint");
        fs::remove(dir / "tool_runtime.exe");
        const auto aggregate_only = load_runtime_requirements(file);
        require(aggregate_only.tool_runtime_executable == migrated.tool_runtime_executable
            && aggregate_only.tool_runtime_arguments == migrated.tool_runtime_arguments,
            "Path-only legacy config failed when the standalone worker was absent");
        const auto request = sessions_v2::detail::process_request(
            dir, migrated, migrated.tool_runtime_executable, dir, migrated.tool_runtime_arguments, {},
            &account_sandbox::configure_filesystem_permissions);
        require(request.arguments == std::vector<std::wstring>({L"--", L"tool_runtime"})
            && request.terminal_launcher == migrated.tool_runtime_executable,
            "PSEC request lost the multi-call worker arguments or trusted launcher");
        require(request.network == account_sandbox::network_access::none
            && request.read_only_paths == migrated.read_execute_roots && !request.deny_write_paths.empty(),
            "Executable migration changed sandbox network/filesystem policy");
        // A launcher selected inside a writable workspace must be rejected
        // before its entrypoint runs. This is the actual native PSEC route.
        wchar_t system_directory[MAX_PATH]{};
        require(GetSystemDirectoryW(system_directory, MAX_PATH) != 0,
            "Cannot locate system command executable for fail-closed probe");
        account_sandbox::native_request untrusted = request;
        untrusted.executable = fs::path(system_directory) / L"cmd.exe";
        untrusted.arguments = {L"/d", L"/c", L"echo SHOULD_NOT_RUN"};
        untrusted.terminal_launcher = dir / L"homegrowth_harness.exe";
        untrusted.timeout_ms = (std::numeric_limits<std::uint32_t>::max)();
        untrusted.terminal.emplace();
        untrusted.terminal->size = {80, 25};
        const auto refused = account_sandbox::run_native(untrusted);
        require(refused.error.has_value() && !refused.started
            && nlohmann::json(*refused.error).dump().find("writable workspace") != std::string::npos,
            "Native PSEC launcher within writable workspace was not rejected fail-closed");
        write(head, "", "\n[runtime]\ntool_runtime_executable={path='homegrowth_harness.exe',arguments=['--','tool_runtime']}\n"
            "terminal_runtime_executable={path='homegrowth_harness.exe',arguments=['--','terminal_runtime_v2']}\n");
        const auto explicit_spec = load_runtime_requirements(file);
        require(explicit_spec.tool_runtime_executable == dir / "homegrowth_harness.exe"
            && explicit_spec.tool_runtime_arguments == std::vector<std::string>({"--", "tool_runtime"})
            && explicit_spec.terminal_runtime.path == dir / "homegrowth_harness.exe"
            && explicit_spec.terminal_runtime.arguments == std::vector<std::string>({"--", "terminal_runtime_v2"}),
            "Explicit path+arguments[] did not preserve both native roles");
        write("version=2\n[permissions]\nread_execute_roots=[]");
        require(policy.read_execute_roots.size() == 1, "Session policy snapshot changed");
        const auto rejects = [&](const std::string& text, const std::string& suffix = "",
            const std::string& expected_field = "", const std::string& runtime_section = "") {
            write(text, suffix, runtime_section);
            try { (void)load_runtime_requirements(file); }
            catch (const sessions_v2::ErrorException& error) {
                const auto packet = nlohmann::json(error.error());
                require(packet.size() == 6 && packet["data"].is_array() && packet["causes"].is_array(),
                    "Configuration error lost its schema");
                if (!expected_field.empty())
                    require(packet["data"].at(0).at("field") == expected_field,
                        "Configuration error did not identify invalid network field");
                return;
            }
            throw std::runtime_error("Invalid/legacy policy was accepted");
        };
        rejects("version=1\n[permissions]\nread_execute_roots=['" + root + "']\nnetwork_access=['none']");
        rejects("version=2\n[permissions]\nread_execute_roots=[]\nnetwork_access=['none']");
        rejects("version=2\n[permissions]\nread_execute_roots=['relative']\nnetwork_access=['none']");
        rejects(head + "write_roots=['" + root + "']");
        rejects(roots, "", "permissions.network_access");
        rejects(roots + "network_access='none'\n", "", "permissions.network_access");
        rejects(roots + "network_access=['unrestricted']\n", "", "permissions.network_access");
        rejects(roots + "network_access=[1]\n", "", "permissions.network_access");
        rejects(roots + "network_access=[true]\n", "", "permissions.network_access");
        rejects(roots + "network_access=['none','none']\n", "", "permissions.network_access");
        rejects(head, "registry_mode='reconcile'\n");
        rejects(head, "\n[sandbox]\naccount_name='legacy-user'\n");
        rejects(head, "", "runtime.tool_runtime_executable",
            "\n[runtime]\ntool_runtime_executable={path='tool_runtime.exe',arguments=[true]}\n");
        rejects(head, "", "runtime.tool_runtime_executable",
            "\n[runtime]\ntool_runtime_executable={path='tool_runtime.exe',arguments='bad'}\n");
        rejects(head, "", "runtime.tool_runtime_executable",
            "\n[runtime]\ntool_runtime_executable={path='tool_runtime.exe',override='bad'}\n");
        std::cout << "runtimev2 network allow-list, PSEC Session snapshot, immutable roots and strict legacy rejection PASS\n";
        return 0;
    }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
