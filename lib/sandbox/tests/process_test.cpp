#include <sandbox>
#include "link_fixture.h"
#include "access/registry.h"
#include "error/error_schema.h"

#include <chrono>
#include <array>
#include <cerrno>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>
#include <thread>
#include <stop_token>
#include <atomic>

#ifdef _WIN32
#include <Windows.h>
#else
#include <unistd.h>
#include <fcntl.h>
#endif

namespace
{
    [[noreturn]] void fail_error(sandbox::Error error)
    {
        std::cerr << nlohmann::json(error).dump(2) << '\n';
        std::exit(1);
    }

    void require(bool value, const char* message)
    {
        if (!value)
        {
            fail_error(sandbox::detail::make_error(
                "sandbox_process_test",
                "assertion_error",
                message));
        }
    }

    std::filesystem::path current_executable()
    {
#ifdef _WIN32
        std::wstring buffer(32768, L'\0');
        const DWORD written = GetModuleFileNameW(
            nullptr,
            buffer.data(),
            static_cast<DWORD>(buffer.size()));
        if (written == 0 || written >= buffer.size())
        {
            fail_error(sandbox::detail::make_native_error(
                "GetModuleFileNameW", GetLastError()));
        }
        buffer.resize(written);
        return std::filesystem::path(buffer);
#else
        std::string buffer(4096, '\0');
        const ssize_t written = readlink(
            "/proc/self/exe",
            buffer.data(),
            buffer.size());
        if (written < 0)
        {
            fail_error(sandbox::detail::make_system_error(
                "readlink(/proc/self/exe)",
                std::error_code(errno, std::generic_category())));
        }
        buffer.resize(static_cast<std::size_t>(written));
        return std::filesystem::path(buffer);
#endif
    }
}

int run_test(int argc, char* argv[])
{
    const char* child = std::getenv("HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD");
    if (child != nullptr && *child != '\0')
    {
        const std::string raw{
            std::istreambuf_iterator<char>(std::cin),
            std::istreambuf_iterator<char>()};
        const nlohmann::json argument =
            nlohmann::json::parse(raw, nullptr, false);
        if (argument.is_object())
        {
            const std::string mode = argument.value("mode", std::string{});
            if (mode == "echo")
            {
                std::cout << "sandbox-process-ok";
                return 0;
            }
            if (mode == "sleep")
            {
                std::cout << "sleeping\n" << std::flush;
                std::this_thread::sleep_for(std::chrono::seconds(5));
                return 0;
            }
            if (mode == "probe_access")
            {
                const std::filesystem::path path = argument.at("path").get<std::string>();
#ifdef _WIN32
                HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                    OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
                if (file == INVALID_HANDLE_VALUE)
                    std::cout << nlohmann::json{{"error", sandbox::detail::make_native_error(
                        "CreateFileW", GetLastError(), path)}}.dump();
                else
                {
                    if (!CloseHandle(file))
                    {
                        std::cout << nlohmann::json{{"error", sandbox::detail::make_native_error(
                            "CloseHandle", GetLastError(), path)}}.dump();
                        return 6;
                    }
                    std::cout << nlohmann::json{{"error", nullptr}}.dump();
                }
#else
                const int file = ::open(path.c_str(), O_RDONLY | O_CLOEXEC);
                if (file < 0)
                    std::cout << nlohmann::json{{"error", sandbox::detail::make_system_error(
                        "open", {errno, std::generic_category()}, path)}}.dump();
                else
                {
                    if (::close(file) != 0)
                    {
                        std::cout << nlohmann::json{{"error", sandbox::detail::make_system_error(
                            "close", {errno, std::generic_category()}, path)}}.dump();
                        return 6;
                    }
                    std::cout << nlohmann::json{{"error", nullptr}}.dump();
                }
#endif
                return 0;
            }
            if (mode == "read_files")
            {
                const auto paths = argument.find("paths");
                if (paths == argument.end() || !paths->is_array())
                    return 3;
                for (const nlohmann::json& value : *paths)
                {
                    if (!value.is_string())
                        return 4;
                    const std::filesystem::path path = value.get<std::string>();
                    std::ifstream input(path, std::ios::binary);
                    if (!input)
                    {
#ifdef _WIN32
                        std::cerr
                            << "read_files failed path="
                            << path.string()
                            << " win32="
                            << GetLastError()
                            << " errno="
                            << errno
                            << '\n';
#else
                        std::cerr
                            << "read_files failed path="
                            << path.string()
                            << " errno="
                            << errno
                            << '\n';
#endif
                        return 5;
                    }
                    std::cout << std::string{
                        std::istreambuf_iterator<char>(input),
                        std::istreambuf_iterator<char>()};
                }
                return 0;
            }
        }
    }

    const std::filesystem::path source_executable = current_executable();
    const std::filesystem::path root =
        std::filesystem::temp_directory_path()
        / "homegrowph-harness-sandbox-process-test";
    const std::filesystem::path executable = root / "runtime" / source_executable.filename();
    std::error_code cleanup_error;
    std::filesystem::remove_all(root, cleanup_error);
#ifdef _WIN32
    if (_wputenv_s(L"HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD", L"1") != 0)
    {
        fail_error(sandbox::detail::make_error(
            "set_process_test_child_marker",
            "operation_failed",
            "could not set process test child marker"));
    }
#else
    if (setenv("HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD", "1", 1) != 0)
    {
        fail_error(sandbox::detail::make_system_error(
            "setenv(process test child marker)",
            std::error_code(errno, std::generic_category())));
    }
#endif
    std::filesystem::create_directories(root);
    std::filesystem::create_directories(executable.parent_path());
    std::filesystem::copy_file(source_executable, executable);
    const std::filesystem::path directory_parent =
        root / "directory-tree" / "nested";
    const std::array<std::filesystem::path, 4> directory_targets{
        directory_parent / "one.txt",
        directory_parent / "two.txt",
        directory_parent / "three.txt",
        directory_parent / "four.txt",
    };
    std::filesystem::create_directories(directory_parent);
    std::string expected_directory_output;
    for (std::size_t index = 0; index < directory_targets.size(); ++index)
    {
        const std::string content =
            "directory-capability-" + std::to_string(index) + "\n";
        std::ofstream output(directory_targets[index], std::ios::binary);
        output << content;
#ifdef _WIN32
        // The child writes through text-mode std::cout on Windows.
        expected_directory_output +=
            "directory-capability-" + std::to_string(index) + "\r\n";
#else
        expected_directory_output += content;
#endif
    }

    const auto runtime_registration = sandbox::registry({executable.parent_path(), sandbox::filesystem_access::read_only},
        sandbox::registry_mode::refresh);
    const auto workspace_registration = sandbox::registry({root, sandbox::filesystem_access::read_write},
        sandbox::registry_mode::refresh);
    require(runtime_registration.registered && workspace_registration.registered,
        "process test registration failed");

    sandbox::process_request normal;
    normal.executable = executable;
    normal.stdin_data = nlohmann::json{{"mode", "echo"}}.dump();
    normal.working_directory = root;
    normal.config = sandbox::config{
        executable.parent_path(),
        sandbox::filesystem_access::read_only};
    require(!normal.config.add(root, sandbox::filesystem_access::read_write).error,
        "workspace permission config failed");
    normal.network = sandbox::network_access::none;
    normal.timeout = std::chrono::seconds(5);
    require(!normal.config.use(runtime_registration).error && !normal.config.use(workspace_registration).error, "explicit registration binding failed");

    const auto normal_status = sandbox::process(normal);
    if (normal_status.error)
        std::cerr << nlohmann::json(*normal_status.error).dump(2) << '\n';
    require(normal_status.value.has_value() && !normal_status.error, "normal process Result");
    const auto& normal_result = normal.results;
    require(!normal_result.state.final_error, "normal sandbox process final error");
    require(normal_result.state.started, "normal sandbox process did not start");
    require(!normal_result.state.timed_out, "normal sandbox process timed out");
    require(normal_result.state.exit_code == 0, "normal sandbox process exit mismatch");
    require(
        normal_result.stdout_text == "sandbox-process-ok",
        "normal sandbox process stdout mismatch");

    sandbox::process_request networked = normal;
    networked.network = sandbox::network_access::internet_client;
    const auto networked_status = sandbox::process(networked);
    require(networked_status.value.has_value() && !networked_status.error,
        "process API rejected internet_client network access");
    require(networked.results.state.started
            && networked.results.state.exit_code == 0
            && networked.results.stdout_text == "sandbox-process-ok",
        "process API did not apply network access at process launch");

    sandbox::process_request file_root;
    file_root.executable = executable;
    file_root.working_directory = root;
    file_root.runtime_config = sandbox::config{
        executable,
        sandbox::filesystem_access::read_only};
    const auto file_root_status = sandbox::registry({executable, sandbox::filesystem_access::read_only}, sandbox::registry_mode::refresh);
    require(file_root_status.path_errors.size() == 1,
        "file runtime root rejection was lost");
    require(file_root_status.path_errors.front().error.type == "unsupported_path",
        "file runtime root rejection type changed");

#ifdef _WIN32
    sandbox::process_request directory;
    directory.executable = executable;
    nlohmann::json file_paths = nlohmann::json::array();
    sandbox::config directory_config;
    require(
        !directory_config.add(
            executable.parent_path(),
            sandbox::filesystem_access::read_only).error,
        "directory-tree executable permission config failed");
    for (const std::filesystem::path& path : directory_targets)
        file_paths.push_back(path.string());
    require(!directory_config.add(
            directory_parent,
            sandbox::filesystem_access::read_only).error,
        "directory permission config failed");
    directory.stdin_data = nlohmann::json{
        {"mode", "read_files"},
        {"paths", std::move(file_paths)},
    }.dump();
    directory.working_directory = root;
    directory.config = std::move(directory_config);
    const auto directory_registered = sandbox::registry({directory_parent, sandbox::filesystem_access::read_only}, sandbox::registry_mode::refresh);
    require(directory_registered.registered.has_value(), "directory registry failed");
    require(!directory.config.use(directory_registered).error && !directory.config.use(runtime_registration).error,
        "directory binding failed");
    directory.timeout = std::chrono::seconds(5);

    const auto directory_status = sandbox::process(directory);
    if (directory_status.error)
        std::cerr << nlohmann::json(*directory_status.error).dump(2) << '\n';
    require(
        directory_status.value.has_value() && !directory_status.error,
        "directory-tree sandbox process Result");
    require(
        directory.results.state.exit_code == 0,
        directory.results.stderr_text.empty()
            ? "directory-tree sandbox process could not read the granted file"
            : directory.results.stderr_text.c_str());
    require(
        directory.results.stdout_text == expected_directory_output,
        "directory-tree sandbox process did not read every file beneath the granted directory");
    sandbox::process_request start_failure = normal;
    start_failure.working_directory = root / "missing-working-directory";
    const auto start_failure_status = sandbox::process(start_failure);
    require(start_failure_status.error.has_value() && !start_failure_status.value,
            "start failure process Result");
    const auto& start_failure_result = start_failure.results;
    require(
        !start_failure_result.state.started,
        "failed sandbox process unexpectedly started");
    require(
        start_failure_result.state.final_error.has_value(),
        "failed sandbox process did not return schema error");
    require(
        start_failure_result.state.final_error->source == "sandbox",
        "sandbox process error source mismatch");
    require(
        start_failure_result.state.final_error->operation == "CreateProcessW",
        "sandbox process error operation mismatch");
    require(
        start_failure_result.state.final_error->type == "system_error",
        "sandbox process error type mismatch");
    require(
        !start_failure_result.state.final_error->data.empty(),
        "sandbox process error data is empty");
    require(
        start_failure_result.state.final_error->causes.empty(),
        "sandbox process start error unexpectedly has causes");
    require(
        nlohmann::json(*start_failure_status.error)
            == nlohmann::json(*start_failure_result.state.final_error),
        "process Result changed native error identity");
    require(
        start_failure_status.error->data.at(0).at("working_directory")
            == sandbox::detail::error_path_text(start_failure.working_directory),
        "process working directory was lost");
#endif

    sandbox::process_request timeout = normal;
    timeout.stdin_data = nlohmann::json{{"mode", "sleep"}}.dump();
    timeout.timeout = std::chrono::milliseconds(100);
    const auto timeout_status = sandbox::process(timeout);
    require(timeout_status.error.has_value() && !timeout_status.value, "timeout process Result");
    require(timeout_status.error->type == "timeout", "timeout semantic error");
    require(timeout_status.error->data.at(0).at("timeout_ms") == 100, "timeout duration lost");
    const auto& timeout_result = timeout.results;
    require(timeout_result.state.started, "timeout sandbox process did not start");
    require(timeout_result.state.timed_out, "sandbox timeout was not reported");
    require(timeout_result.state.terminated, "sandbox timeout did not terminate process");
    if (timeout_result.state.os_error_before_termination)
    {
        require(
            timeout_result.state.os_error_before_termination->source == "sandbox",
            "sandbox timeout pre-termination error source mismatch");
        require(
            !timeout_result.state.os_error_before_termination->operation.empty(),
            "sandbox timeout pre-termination error operation is empty");
        require(
            timeout_result.state.os_error_before_termination->type == "system_error"
                || timeout_result.state.os_error_before_termination->type
                    == "operation_failed",
            "sandbox timeout pre-termination error type mismatch");
    }

    sandbox::process_request cancellation = normal;
    cancellation.stdin_data = nlohmann::json{{"mode", "sleep"}}.dump();
    std::stop_source cancel_source;
    cancellation.stop_token = cancel_source.get_token();
    std::atomic<bool> child_running{false};
    cancellation.stdout_sink = {&child_running,
        [](void* raw, std::string_view) -> sandbox::Result<void>
        {
            auto& started = *static_cast<std::atomic<bool>*>(raw);
            started.store(true);
            started.notify_one();
            return sandbox::Result<void>::success();
        }};
    std::chrono::steady_clock::time_point cancelled_at;
    std::jthread canceller([&]
    {
        child_running.wait(false);
        cancelled_at = std::chrono::steady_clock::now();
        cancel_source.request_stop();
    });
    const auto cancelled = sandbox::process(cancellation);
    child_running.store(true);
    child_running.notify_one();
    canceller.join();
    require(cancelled.error && cancelled.error->type == "cancelled", "Cancel must return a structured semantic error");
    require(cancellation.results.state.cancelled && cancellation.results.state.terminated,
        "Cancel did not stop the owned tool process");
    require(std::chrono::steady_clock::now() - cancelled_at < std::chrono::milliseconds(500),
        "Cancel waited for the sleeping tool to complete");

    const auto unregistered = root / "unregistered";
    std::filesystem::create_directory(unregistered);
    { std::ofstream file(unregistered / "file.txt"); file << "private"; }
    sandbox::process_request probe;
    probe.executable = executable;
    probe.working_directory = root;
    probe.runtime_config = sandbox::config{
        executable.parent_path(),
        sandbox::filesystem_access::read_only};
    require(!probe.runtime_config.use(runtime_registration).error, "runtime binding failed");
    probe.config = sandbox::config{
        unregistered,
        sandbox::filesystem_access::read_only};
    require(probe.config.requests(unregistered, sandbox::filesystem_access::read_only)
        && !probe.config.requests(unregistered, sandbox::filesystem_access::read_write)
        && !probe.config.filesystem_bound(), "filesystem declarations lost exact access");
    probe.stdin_data = nlohmann::json{{"mode", "probe_access"}, {"path", (unregistered / "file.txt").string()}}.dump();
    probe.timeout = std::chrono::seconds(5);
    const auto denied = sandbox::process(probe);
    require(!denied.error && probe.results.state.started && probe.results.state.exit_code == 0,
        "missing registration was checked before tool execution");
    const auto native_denied = nlohmann::json::parse(probe.results.stdout_text).at("error");
#ifdef _WIN32
    require(native_denied.at("data").at(0).at("code") == ERROR_ACCESS_DENIED, "native ACCESS_DENIED was lost");
#else
    require(native_denied.at("data").at(0).at("code") == EACCES, "native EACCES was lost");
#endif
    require(native_denied.size() == 6 && native_denied.at("data").at(0).at("path")
        == sandbox::detail::error_path_text(unregistered / "file.txt"), "native denied error path was lost");
    const auto granted = sandbox::registry({unregistered, sandbox::filesystem_access::read_only}, sandbox::registry_mode::reconcile);
    require(granted.registered.has_value(), "explicit workspace registry failed");
    sandbox::config different_access{
        unregistered,
        sandbox::filesystem_access::read_write};
    require(!different_access.use(granted).error && !different_access.filesystem_bound(),
        "read-only registration satisfied a read-write declaration");
    require(!probe.config.use(granted).error, "explicit workspace binding failed");
    require(probe.config.filesystem_bound(), "successful exact registration did not bind the declaration");
    require(!sandbox::process(probe).error && nlohmann::json::parse(probe.results.stdout_text).at("error").is_null(),
        "process could not use explicitly registered workspace");

    const auto link_root = root / "rejected-links";
    const auto external = root / "outside-link-policy";
    std::filesystem::create_directory(link_root);
    std::filesystem::create_directory(external);
    const auto linked_fixture = sandbox_test::directory_link(
        external, link_root / "directory-link");
    if (linked_fixture.error)
        fail_error(std::move(*linked_fixture.error));
    for (const auto mode : {sandbox::registry_mode::refresh, sandbox::registry_mode::reconcile})
    {
        sandbox::process_request linked = normal;
        linked.config = sandbox::config{
            executable.parent_path(),
            sandbox::filesystem_access::read_only};
        require(!linked.config.add(
                link_root,
                sandbox::filesystem_access::read_only).error,
            "linked path config failed");
        const auto registered = sandbox::registry({link_root, sandbox::filesystem_access::read_only}, mode);
        const auto& errors = registered.path_errors;
        require(errors.size() == 1 && errors.front().path == link_root / "directory-link"
            && errors.front().error.type == "unsupported_path", "registry link rejection lost its path");
    }
    std::filesystem::remove(link_root / "directory-link");
    std::filesystem::remove_all(root, cleanup_error);
#ifdef _WIN32
    _wputenv_s(L"HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD", L"");
#else
    unsetenv("HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD");
#endif
    std::cout << "sandbox process tests passed\n";
    return 0;
}

int main(int argc, char* argv[])
{
    return run_test(argc, argv);
}



