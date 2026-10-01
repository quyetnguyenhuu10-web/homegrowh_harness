#include <sandbox>
#include <registry.h>
#include "error_schema.h"

#include <chrono>
#include <array>
#include <cerrno>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>

#ifdef _WIN32
#include <Windows.h>
#else
#include <unistd.h>
#endif

namespace
{
    void require(bool value, const char* message)
    {
        if (!value)
            throw std::runtime_error(message);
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
            throw std::system_error(
                static_cast<int>(GetLastError()),
                std::system_category(),
                "GetModuleFileNameW");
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
            throw std::system_error(
                errno,
                std::generic_category(),
                "readlink(/proc/self/exe)");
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
                std::this_thread::sleep_for(std::chrono::seconds(5));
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

    const std::filesystem::path executable = current_executable();
    const std::filesystem::path root =
        std::filesystem::temp_directory_path()
        / "homegrowph-harness-sandbox-process-test";
    const std::filesystem::path state_path =
        std::filesystem::temp_directory_path()
        / "homegrowph-harness-sandbox-process-test.state";
    std::error_code cleanup_error;
    std::filesystem::remove_all(root, cleanup_error);
    std::filesystem::remove(state_path, cleanup_error);
#ifdef _WIN32
    if (_wputenv_s(
            L"HOMEGROWPH_SANDBOX_REGISTRY_STATE",
            state_path.c_str()) != 0)
    {
        throw std::runtime_error("could not set process test registry state path");
    }
    if (_wputenv_s(L"HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD", L"1") != 0)
        throw std::runtime_error("could not set process test child marker");
#else
    if (setenv(
            "HOMEGROWPH_SANDBOX_REGISTRY_STATE",
            state_path.c_str(),
            1) != 0)
    {
        throw std::system_error(
            errno,
            std::generic_category(),
            "setenv(process test registry state)");
    }
    if (setenv("HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD", "1", 1) != 0)
    {
        throw std::system_error(
            errno,
            std::generic_category(),
            "setenv(process test child marker)");
    }
#endif
    std::filesystem::create_directories(root);
    const std::filesystem::path file_only_parent =
        root / "file-only" / "nested";
    const std::array<std::filesystem::path, 4> file_only_targets{
        file_only_parent / "one.txt",
        file_only_parent / "two.txt",
        file_only_parent / "three.txt",
        file_only_parent / "four.txt",
    };
    std::filesystem::create_directories(file_only_parent);
    std::string expected_file_only_output;
    for (std::size_t index = 0; index < file_only_targets.size(); ++index)
    {
        const std::string content =
            "file-capability-" + std::to_string(index) + "\n";
        std::ofstream output(file_only_targets[index], std::ios::binary);
        output << content;
#ifdef _WIN32
        // The child writes through text-mode std::cout on Windows.
        expected_file_only_output +=
            "file-capability-" + std::to_string(index) + "\r\n";
#else
        expected_file_only_output += content;
#endif
    }

    const auto registration = sandbox::registry({
        {executable, sandbox::permission::read_only},
        {root, sandbox::permission::read_write},
    }, true);
    require(!registration.final_error, "process test registry final error");
    require(
        registration.permissions.size() == 2,
        "process test registry permission count mismatch");

    sandbox::process_request normal;
    normal.executable = executable;
    normal.stdin_data = nlohmann::json{{"mode", "echo"}}.dump();
    normal.working_directory = root;
    normal.config = sandbox::config{
        sandbox::read_only(executable),
        sandbox::read_write(root),
        sandbox::network(sandbox::network_access::none),
    };
    normal.timeout = std::chrono::seconds(5);

    const auto normal_status = sandbox::process(normal);
    if (normal_status.error)
        std::cerr << nlohmann::json(*normal_status.error).dump(2) << '\n';
    require(normal_status.value.has_value() && !normal_status.error, "normal process Result");
    const auto& normal_result = normal.results;
    require(!normal_result.state.final_error, "normal sandbox process final error");
    require(!normal_result.state.config.final_error, "normal sandbox config error");
    require(normal_result.state.started, "normal sandbox process did not start");
    require(!normal_result.state.timed_out, "normal sandbox process timed out");
    require(normal_result.state.exit_code == 0, "normal sandbox process exit mismatch");
    require(
        normal_result.stdout_text == "sandbox-process-ok",
        "normal sandbox process stdout mismatch");

#ifdef _WIN32
    sandbox::process_request file_only;
    file_only.executable = executable;
    nlohmann::json file_paths = nlohmann::json::array();
    sandbox::config file_only_config;
    require(
        !file_only_config.add(sandbox::read_only(executable)).error,
        "file-only executable permission config failed");
    for (const std::filesystem::path& path : file_only_targets)
    {
        file_paths.push_back(path.string());
        require(
            !file_only_config.add(sandbox::read_only(path)).error,
            "file-only path permission config failed");
    }
    require(
        !file_only_config.add(
            sandbox::network(sandbox::network_access::none)).error,
        "file-only network config failed");
    file_only.stdin_data = nlohmann::json{
        {"mode", "read_files"},
        {"paths", std::move(file_paths)},
    }.dump();
    file_only.working_directory = root;
    file_only.config = std::move(file_only_config);
    file_only.refresh = true;
    file_only.timeout = std::chrono::seconds(5);

    const auto file_only_status = sandbox::process(file_only);
    if (file_only_status.error)
        std::cerr << nlohmann::json(*file_only_status.error).dump(2) << '\n';
    require(
        file_only_status.value.has_value() && !file_only_status.error,
        "file-only sandbox process Result");
    require(
        file_only.results.state.exit_code == 0,
        file_only.results.stderr_text.empty()
            ? "file-only sandbox process could not read the granted file"
            : file_only.results.stderr_text.c_str());
    require(
        file_only.results.stdout_text == expected_file_only_output,
        "file-only sandbox process did not read every individually granted file");
#endif

#ifdef _WIN32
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

    std::filesystem::remove_all(root, cleanup_error);
    std::filesystem::remove(state_path, cleanup_error);
#ifdef _WIN32
    _wputenv_s(L"HOMEGROWPH_SANDBOX_REGISTRY_STATE", L"");
    _wputenv_s(L"HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD", L"");
#else
    unsetenv("HOMEGROWPH_SANDBOX_REGISTRY_STATE");
    unsetenv("HOMEGROWPH_SANDBOX_PROCESS_TEST_CHILD");
#endif
    std::cout << "sandbox process tests passed\n";
    return 0;
}

int main(int argc, char* argv[])
{
    try
    {
        return run_test(argc, argv);
    }
    catch (const sandbox::detail::error_exception& exception)
    {
        std::cerr << nlohmann::json(exception.error()).dump(2) << '\n';
        return 1;
    }
    catch (const std::exception& exception)
    {
        std::cerr << exception.what() << '\n';
        return 1;
    }
}
