#include <account_sandbox>
#include "windows/policy/specification.h"
#include "windows/policy/native_policy.h"
#include "windows/process/startup.h"
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <string_view>

int wmain(int argc, wchar_t** argv)
{
    // Codex MXC availability: create/close a PSEC and prepare its startup attribute.
    // No token classification, legacy dispatcher, ACL mutation, or unsandboxed fallback.
    if (argc == 3 && std::wstring_view(argv[1]) == L"--probe-psec")
    {
        try
        {
            const auto workspace = std::filesystem::absolute(argv[2]);
            const auto policy = account_sandbox::detail::filesystem_specification(
                workspace, {}, account_sandbox::network_access::none);
            account_sandbox::detail::security_environment environment(policy, workspace);
            STARTUPINFOW basic{};
            account_sandbox::detail::process_startup startup(basic, nullptr, environment.get(), {});
            std::cout << "{\"status\":\"PSEC_AVAILABLE\"}\n";
            return 0;
        }
        catch (const account_sandbox::ErrorException& error)
        {
            std::cout << nlohmann::json({{"status", "PSEC_UNAVAILABLE"}, {"error", error.error()}}).dump()
                      << std::endl;
            return 1;
        }
        catch (const std::exception& error)
        {
            std::cout << nlohmann::json({{"status", "PSEC_UNAVAILABLE"}, {"message", error.what()}}).dump()
                      << std::endl;
            return 1;
        }
    }
    // Arguments: repository, node.exe, rw|ro, none|internet_client, loopback=0|1, output.log, timeout_ms,
    // fixture_workspace
    if (argc != 9)
    {
        std::cerr << "Usage: case <repo> <node> <rw|ro> <none|internet_client> <0|1> <log> <timeout_ms> "
                     "<fixture_workspace>\n";
        return 2;
    }
    using namespace std::chrono;
    const auto start = steady_clock::now();
    try
    {
        const std::filesystem::path repo = std::filesystem::absolute(argv[1]);
        std::ofstream sink;
        sink.open(std::filesystem::path(argv[6]), std::ios::binary | std::ios::trunc);
        if (!sink)
            throw std::runtime_error("Cannot open output log");

        account_sandbox::native_request req;
        req.workspace = std::filesystem::absolute(argv[8]);
        req.working_directory = repo;
        req.executable = argv[2];
        req.arguments = {L"--test", L"plugins/codex_gateway/tests/*.test.mjs"};
        // MXC grants are not automatically recursive at volume roots.
        // Grant the repository explicitly in either access mode, as Codex's
        // policy adapter does after materializing its filesystem permissions.
        req.read_only_paths = {L"C:\\", L"D:\\"};
        if (!req.executable.parent_path().empty())
            req.read_only_paths.push_back(req.executable.parent_path());
        if (std::wstring_view(argv[3]) == L"rw")
            req.write_paths.push_back(repo);
        else if (std::wstring_view(argv[3]) == L"ro")
            req.read_only_paths.push_back(repo);
        else
            throw std::runtime_error("Unknown filesystem mode");

        if (std::wstring_view(argv[4]) == L"internet_client")
            req.network = account_sandbox::network_access::internet_client;
        else if (std::wstring_view(argv[4]) != L"none")
            throw std::runtime_error("Unknown network mode");

        if (std::wstring_view(argv[5]) == L"1")
            req.host_loopback = true;
        else if (std::wstring_view(argv[5]) != L"0")
            throw std::runtime_error("Unknown loopback mode");

        const auto timeout = std::stoul(argv[7]);
        if (timeout == 0 || timeout > 300000)
            throw std::runtime_error("Timeout must be 1..300000ms");
        req.timeout_ms = static_cast<std::uint32_t>(timeout);
        // No named-pipe bridge: output is inherited from a parent-opened file.
        // This avoids an unrelated outer-sandbox pipe ACL failure in nested probes.
        const auto result = account_sandbox::run_native(req);
        {
            std::ifstream raw(req.workspace / L"sandbox_output.txt", std::ios::binary);
            sink << raw.rdbuf();
            sink.flush();
        }
        const auto elapsed = duration_cast<milliseconds>(steady_clock::now() - start).count();
        nlohmann::json report = {
            {"status", result.error && result.error->type == "timeout" ? "HANG"
                       : !result.started                               ? "LAUNCH_ERROR"
                       : result.exit_code == 0 && !result.error        ? "PASS"
                                                                       : "TEST_FAIL"},
            {"elapsed_ms", elapsed},
            {"filesystem_scope", "repository"},
            {"workspace", req.workspace.u8string().empty() ? "" : req.workspace.string()},
            {"started", result.started},
            {"exit_code", result.exit_code},
            {"native_error", result.native_error},
            {"message", result.message},
            {"error", result.error ? nlohmann::json(*result.error) : nlohmann::json(nullptr)}};
        std::cout << report.dump() << std::endl;
        return report["status"] == "PASS" ? 0 : report["status"] == "HANG" ? 124 : 1;
    }
    catch (const std::exception& e)
    {
        nlohmann::json error = {
            {"status", "RUNNER_ERROR"},
            {"message", e.what()},
            {"elapsed_ms", duration_cast<milliseconds>(steady_clock::now() - start).count()}};
        std::cout << error.dump() << std::endl;
        return 2;
    }
}
