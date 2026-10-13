#include <sandbox>

#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <thread>

#include <fcntl.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

namespace
{
    int fail(const char* message)
    {
        std::cerr << message << '\n';
        return 1;
    }

    int child(const std::filesystem::path& marker, const std::filesystem::path& denied_path,
        bool allow_pty)
    {
        std::this_thread::sleep_for(std::chrono::milliseconds(1100));
        const int file = ::open(denied_path.c_str(), O_RDONLY);
        const bool file_denied = file == -1 && errno == EACCES;
        if (file >= 0) ::close(file);
        const int socket_fd = ::socket(AF_INET, SOCK_STREAM, 0);
        const bool network_denied = socket_fd == -1 && errno == EPERM;
        if (socket_fd >= 0) ::close(socket_fd);
        const int unrelated_device = ::open("/dev/random", O_RDONLY | O_CLOEXEC);
        const bool unrelated_denied = unrelated_device == -1 && errno == EACCES;
        if (unrelated_device >= 0) ::close(unrelated_device);
        const int ptmx = ::open("/dev/ptmx", O_RDWR | O_NOCTTY | O_CLOEXEC);
        const bool pty_policy_correct = allow_pty
            ? ptmx >= 0 : ptmx == -1 && errno == EACCES;
        if (ptmx >= 0) ::close(ptmx);
        const bool isolated = file_denied && network_denied
            && unrelated_denied && pty_policy_correct;
        std::ofstream out(marker);
        out << "survived=" << isolated
            << ";session=" << ::getsid(0) << ";pid=" << ::getpid() << '\n';
        out.flush();
        return out && isolated ? 0 : 1;
    }

    bool bind(sandbox::config& destination, const std::filesystem::path& root,
        sandbox::filesystem_access access)
    {
        auto permission = sandbox::registry({root, access}, sandbox::registry_mode::reconcile);
        return permission.registered.has_value() && !permission.final_error
            && !destination.use(permission).error;
    }

    bool verify_survival(const sandbox::detached_process_request& request,
        const std::filesystem::path& marker, bool kill_launcher)
    {
        int descriptors[2];
        if (::pipe2(descriptors, O_CLOEXEC) != 0)
            return false;
        const pid_t launcher = ::fork();
        if (launcher < 0) return false;
        if (launcher == 0)
        {
            ::close(descriptors[0]);
            const auto result = sandbox::launch_detached(request);
            const std::uint64_t pid = result.value ? result.value->process_id : 0;
            if (result.error) std::cerr << nlohmann::json(*result.error).dump(2) << '\n';
            (void)::write(descriptors[1], &pid, sizeof(pid));
            ::close(descriptors[1]);
            if (kill_launcher && !result.error)
                for (;;) ::pause(); // Test kills this process after launch succeeds.
            _exit(result.error ? 1 : 0);
        }
        ::close(descriptors[1]);
        std::uint64_t detached_pid = 0;
        const ssize_t pid_bytes = ::read(descriptors[0], &detached_pid, sizeof(detached_pid));
        ::close(descriptors[0]);
        if (kill_launcher && pid_bytes == sizeof(detached_pid) && detached_pid != 0)
            ::kill(launcher, SIGKILL);
        int code = 0;
        const bool waited = ::waitpid(launcher, &code, 0) == launcher;
        if (!waited || pid_bytes != sizeof(detached_pid) || detached_pid == 0)
            return false;
        if (kill_launcher ? (!WIFSIGNALED(code) || WTERMSIG(code) != SIGKILL)
            : (!WIFEXITED(code) || WEXITSTATUS(code) != 0))
            return false;
        if (std::filesystem::exists(marker))
            return false;

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
        while (!std::filesystem::exists(marker) && std::chrono::steady_clock::now() < deadline)
            std::this_thread::sleep_for(std::chrono::milliseconds(40));
        if (!std::filesystem::exists(marker))
            return false;
        std::string recorded;
        { std::ifstream input(marker); std::getline(input, recorded); }
        return recorded.find("survived=1;") == 0
            && recorded.find("pid=" + std::to_string(detached_pid)) != std::string::npos;
    }
}

int main(int argc, char** argv)
{
    if (argc == 4 && (std::string(argv[1]) == "--sandbox-child"
        || std::string(argv[1]) == "--sandbox-pty-child"))
        return child(argv[2], argv[3], std::string(argv[1]) == "--sandbox-pty-child");
    if (argc != 1) return fail("invalid test arguments");

    const auto root = std::filesystem::temp_directory_path()
        / ("hh-sandbox-detached-linux-" + std::to_string(::getpid()));
    const auto runtime = root / "runtime" / "child";
    const auto workspace = root / "workspace";
    const auto secret = root / "ungranted" / "private.txt";
    const auto marker = workspace / "result.txt";
    std::error_code file_error;
    std::filesystem::create_directories(runtime.parent_path());
    std::filesystem::create_directories(workspace);
    std::filesystem::create_directories(secret.parent_path());
    { std::ofstream output(secret); output << "not granted"; }
    std::filesystem::copy_file("/proc/self/exe", runtime,
        std::filesystem::copy_options::overwrite_existing);
    std::filesystem::permissions(runtime, std::filesystem::perms::owner_exec,
        std::filesystem::perm_options::add);

    sandbox::detached_process_request request;
    request.executable = runtime;
    request.arguments = {"--sandbox-child", marker.string(), secret.string()};
    request.working_directory = workspace;
    request.network = sandbox::network_access::none;
    request.config = {workspace, sandbox::filesystem_access::read_write};
    request.runtime_config = {runtime.parent_path(), sandbox::filesystem_access::read_only};
    if (!bind(request.config, workspace, sandbox::filesystem_access::read_write)
        || !bind(request.runtime_config, runtime.parent_path(), sandbox::filesystem_access::read_only))
        return fail("could not bind detached Linux filesystem permissions");

    if (!verify_survival(request, marker, false))
        return fail("detached Linux child did not survive ordinary launcher exit with Landlock/seccomp");

    const auto killed_marker = workspace / "killed-launcher-result.txt";
    request.arguments[1] = killed_marker.string();
    if (!verify_survival(request, killed_marker, true))
        return fail("detached Linux child did not survive SIGKILL of launcher with Landlock/seccomp");

    // The extra device capability must be explicit, narrow, and independent
    // of network/filesystem policy. The default above proves /dev/ptmx denied.
    const auto pty_marker = workspace / "pty-opt-in-result.txt";
    request.allow_pty_devices = true;
    request.arguments = {"--sandbox-pty-child", pty_marker.string(), secret.string()};
    if (!verify_survival(request, pty_marker, false))
        return fail("Linux PTY opt-in did not preserve isolation or grant /dev/ptmx");
    request.allow_pty_devices = false;

    auto missing = request;
    missing.executable = runtime.parent_path() / "nonexistent";
    const auto missing_result = sandbox::launch_detached(missing);
    if (!missing_result.error || missing_result.value
        || missing_result.error->operation != "execv")
        return fail("missing detached executable did not report execv error");

    auto missing_directory = request;
    missing_directory.working_directory = root / "nonexistent-workdir";
    const auto bad_directory_result = sandbox::launch_detached(missing_directory);
    if (!bad_directory_result.error || bad_directory_result.value
        || bad_directory_result.error->operation != "chdir")
        return fail("missing detached working directory did not report chdir error");

    auto invalid_argument = request;
    invalid_argument.arguments.push_back(std::string("bad\0arg", 7));
    const auto invalid_argument_result = sandbox::launch_detached(invalid_argument);
    if (!invalid_argument_result.error || invalid_argument_result.value
        || invalid_argument_result.error->type != "invalid_argument")
        return fail("detached argument containing NUL was accepted");

    std::filesystem::remove_all(root, file_error);
    std::cout << "Linux detached sandbox: launcher exit/SIGKILL, PTY opt-in, filesystem and network isolation PASS\n";
    return 0;
}
