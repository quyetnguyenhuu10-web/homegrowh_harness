#include <sandbox>
#include "linux/process/child_setup_error.h"
#include "error/error.shared_leaf.h"
#include <iostream>
#include <stdexcept>

namespace
{
void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
} // namespace
int main()
{
    using namespace sandbox::detail;
    using namespace sandbox::detail::process::linux;
    using sandbox::detail::filesystem::linux::landlock_error_stage;
    try
    {
        sandbox::process_request request;
        request.executable = "fixture/program";
        request.working_directory = "fixture/cwd";
        process_config selected;
        selected.network = sandbox::network_access::none;
        selected.filesystem.push_back(
            {std::filesystem::path("fixture/root"), sandbox::filesystem_access::read_only, {}, {}});
        child_error_packet packet{};
        packet.stage = child_error_stage::apply_landlock;
        packet.error = 13;
        packet.detail = static_cast<std::uint32_t>(landlock_error_stage::open_path);
        packet.permission_index = 0;
        packet.cleanup_error = 9;
        packet.cleanup_detail = static_cast<std::uint32_t>(landlock_error_stage::close_ruleset);
        const auto combined = child_setup_error(packet, request, selected);
        require(combined.causes.size() == 2, "native setup and cleanup errors were not both retained");
        require(combined.causes[0].operation == "open(landlock_path)" &&
                    combined.causes[0].data.front().at("code") == 13 &&
                    combined.causes[0].data.front().at("path") ==
                        error_path_text(selected.filesystem[0].path),
                "native permission identity/path/code changed");
        require(combined.causes[1].operation == "close(landlock_ruleset)" &&
                    combined.causes[1].data.front().at("code") == 9,
                "independent cleanup cause changed");
        const nlohmann::json encoded = combined;
        require(encoded.size() == 6 && encoded.at("causes").is_array() && encoded.at("data").is_array(),
                "child setup error lost the six-field schema");
        packet = {};
        packet.stage = child_error_stage::apply_landlock;
        packet.detail = static_cast<std::uint32_t>(landlock_error_stage::query_abi);
        packet.native_result = -7;
        const auto abi = child_setup_error(packet, request, selected);
        require(abi.type == "protocol_error" && !abi.data.front().contains("code") &&
                    abi.data.back().at("native_result") == -7,
                "invalid ABI result was reinterpreted as errno");
        packet.detail = static_cast<std::uint32_t>(landlock_error_stage::unsupported);
        const auto unsupported = child_setup_error(packet, request, selected);
        require(unsupported.type == "dependency_error" && !unsupported.data.front().contains("code"),
                "missing enforcement support was changed to an OS failure");
        packet = {};
        packet.stage = child_error_stage::apply_network;
        packet.detail = static_cast<std::uint32_t>(network_error_stage::unsupported_architecture);
        const auto network = child_setup_error(packet, request, selected);
        require(network.type == "dependency_error" &&
                    network.data.front().at("network_stage") == packet.detail,
                "unsupported network architecture lost its native stage");
        packet = {};
        packet.stage = child_error_stage::execute;
        packet.error = 2;
        const auto execute = child_setup_error(packet, request, selected);
        require(execute.operation == "execv" &&
                    execute.data.front().at("path") == error_path_text(request.executable),
                "failed executable identity changed");
        packet.stage = static_cast<child_error_stage>(999);
        const auto unknown = child_setup_error(packet, request, selected);
        require(unknown.type == "protocol_error" && unknown.data.front().at("stage") == 999,
                "unknown child packet stage was silently accepted");
        std::cout << "Native child setup facts, paths and causal cleanup contract PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
