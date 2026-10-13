#include <session/runtime_requirements.h>
#include <tool/process_request.h>
#include <error/error.h>
#include <fstream>
#include <iostream>
#include <chrono>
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
        const auto write = [&](const std::string& head, const std::string& suffix = "") {
            std::ofstream out(file); out << head << tail << suffix; out.close();
            require(bool(out), "Cannot write fixture");
        };
        const auto roots = "version=2\n[permissions]\nread_execute_roots=['" + root + "']\n";
        const auto head = roots + "network_access=['none','internet_client']\n";
        write(head);
        const auto policy = load_runtime_requirements(file);
        require(policy.read_execute_roots.size() == 1 && policy.read_execute_roots[0] == dir.root_path(),
            "Root policy was inferred from artifact paths");
        require(policy.tool_runtime_executable == dir / "worker.exe", "Relative artifact path did not resolve");
        require(policy.network == account_sandbox::network_access::none,
            "TOML allow-list must never select active network access");
        require(policy.allowed_network_access.size() == 2
            && policy.allowed_network_access[0] == account_sandbox::network_access::none
            && policy.allowed_network_access[1] == account_sandbox::network_access::internet_client,
            "Network allow-list was not parsed");
        auto internet = policy;
        internet.network = account_sandbox::network_access::internet_client;
        const auto enabled_request = sessions_v2::detail::process_request(
            dir, internet, internet.tool_runtime_executable, dir, {});
        require(enabled_request.network == account_sandbox::network_access::internet_client,
            "Internet permission was not propagated to the PSEC native request");
        const auto blocked = load_runtime_requirements(file);
        const auto blocked_request = sessions_v2::detail::process_request(
            dir, blocked, blocked.tool_runtime_executable, dir, {});
        require(blocked_request.network == account_sandbox::network_access::none,
            "Network deny was not propagated to the PSEC native request");
        require(internet.network == account_sandbox::network_access::internet_client,
            "Changing another Session snapshot mutated the original network permission");
        write("version=2\n[permissions]\nread_execute_roots=[]");
        require(policy.read_execute_roots.size() == 1, "Session policy snapshot changed");
        const auto rejects = [&](const std::string& text, const std::string& suffix = "",
            const std::string& expected_field = "") {
            write(text, suffix);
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
        std::cout << "runtimev2 network allow-list, PSEC Session snapshot, immutable roots and strict legacy rejection PASS\n";
        return 0;
    }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
