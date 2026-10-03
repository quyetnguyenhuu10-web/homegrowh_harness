#include <session/runtime_requirements.h>
#include <error/error.h>

#include <cerrno>
#include <chrono>
#include <fstream>
#include <iostream>
#include <stdexcept>

namespace
{
    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    void write(const std::filesystem::path& path, const std::string& content)
    {
        errno = 0;
        std::ofstream stream(path, std::ios::binary);
        if (!stream) throw std::system_error(errno, std::generic_category(), path.string());
        stream << content;
        stream.close();
        if (!stream) throw std::system_error(errno, std::generic_category(), path.string());
    }

    const std::string valid_settings = R"([runtime]
	registry_mode = "refresh"
executable_directory = { path = "../executable", access = "read_only" }
config_directory = { path = ".", access = "read_only" }
tool_runtime_executable = { path = "../executable/tool_runtime.exe" }
node_executable = { path = "../executable/node/node.exe" }
edit_file_executable = { path = "../executable/edit_file.exe" }
tool_host = { path = "../executable/tools/tool_host.js" }
tool_runtime_tools = { path = "../executable/tools" }
)";

    std::string replace(const std::string& from, const std::string& to)
    {
        std::string text = valid_settings;
        const auto at = text.find(from);
        require(at != std::string::npos, "test settings entry not found");
        text.replace(at, from.size(), to);
        return text;
    }

    sessions::Error expect_failure(
        const std::filesystem::path& settings, const char* type, const char* field)
    {
        try { (void)sessions::detail::load_runtime_requirements(settings); }
        catch (const sessions::ErrorException& exception)
        {
            const auto& error = exception.error();
            require(error.source == "sessions", "error source changed");
            require(error.operation == "load_runtime_requirements", "error operation changed");
            require(error.type == type, "error type changed");
            const nlohmann::json packet(error);
            require(packet.size() == 6 && packet.at("data").is_array()
                && packet.at("causes").is_array(), "error contract changed");
            if (field) require(error.data.front().at("field") == field, "invalid field lost");
            return error;
        }
        throw std::runtime_error("invalid runtime settings were accepted");
    }

    void run(const std::filesystem::path& root)
    {
        const auto executable = root / "executable";
        const auto config = root / "configs";
        std::filesystem::create_directories(executable / "node");
        std::filesystem::create_directories(executable / "tools");
        std::filesystem::create_directories(config);
        for (const auto& file : {executable / "tool_runtime.exe", executable / "node/node.exe",
                                executable / "edit_file.exe", executable / "tools/tool_host.js"})
            write(file, "fixture");
        write(root / "outside.exe", "fixture");
        const auto settings = config / "settings.toml";
        write(settings, valid_settings);
        auto loaded = sessions::detail::load_runtime_requirements(settings);
        require(loaded.registry_mode == sandbox::registry_mode::refresh
                && loaded.permissions.size() == 2,
            "directory permissions failed to load");
        write(settings, replace("registry_mode = \"refresh\"", "registry_mode = \"reconcile\""));
        require(sessions::detail::load_runtime_requirements(settings).registry_mode == sandbox::registry_mode::reconcile,
            "reconcile mode failed to load");
        for (const auto& invalid : {"true", "false", "\"reuse\"", "\"invalid\"", "1"})
        {
            write(settings, replace("registry_mode = \"refresh\"", std::string("registry_mode = ") + invalid));
            expect_failure(settings, "configuration_error", "runtime.registry_mode");
        }
        write(settings, valid_settings);
        require(loaded.tool_runtime_executable == std::filesystem::canonical(executable / "tool_runtime.exe"),
            "relative executable path did not resolve");
#ifdef _WIN32
        if (std::filesystem::exists(executable / "NODE/NODE.EXE"))
        {
            write(settings, replace("../executable/node/node.exe", "../EXECUTABLE/NODE/NODE.EXE"));
            require(sessions::detail::load_runtime_requirements(settings).permissions.size() == 2,
                "Windows path casing changed directory containment");
        }
#endif

        write(settings, replace("access = \"read_only\"", "access = \"read_write\""));
        const auto writable = sessions::detail::load_runtime_requirements(settings);
        require(writable.permissions.size() == 2
                && writable.permissions.front().access == sandbox::filesystem_access::read_write,
            "explicit directory read_write access was rejected");
        write(settings, replace(", access = \"read_only\"", ""));
        expect_failure(settings, "configuration_error", "runtime.executable_directory.access");
        write(settings, replace("access = \"read_only\"", "access = \"execute\""));
        expect_failure(settings, "configuration_error", "runtime.executable_directory.access");
        write(settings, replace("path = \"../executable\"", "path = \"../executable/tool_runtime.exe\""));
        expect_failure(settings, "configuration_error", "runtime.executable_directory.path");
        write(settings, replace("../executable/node/node.exe", "../outside.exe"));
        expect_failure(settings, "configuration_error", "runtime.node_executable.path");
        write(settings, replace("config_directory = { path = \".\"", "config_directory = { path = \"../executable\""));
        expect_failure(settings, "configuration_error", "runtime.config_directory.path");
        write(settings, replace("../executable/node/node.exe", "../executable/node/missing.exe"));
        const auto native = expect_failure(settings, "system_error", nullptr);
        const auto& facts = native.data.front();
        std::error_code original;
        (void)std::filesystem::status(executable / "node/missing.exe", original);
        require(facts.at("code") == original.value(), "native filesystem code changed");
        require(facts.at("category") == original.category().name(), "native category changed");
        require(facts.at("api") == "std::filesystem::status", "native API was lost");
        write(settings, "[runtime\n");
        expect_failure(settings, "configuration_error", "runtime.settings");
    }
}

int main()
{
    std::filesystem::path root;
    std::optional<sessions::Error> failure;
    try
    {
        const auto stamp = std::chrono::steady_clock::now().time_since_epoch().count();
        root = std::filesystem::current_path() / ("runtime-requirements-test-" + std::to_string(stamp));
        run(root);
    }
    catch (...) { failure = sessions::detail::exception_error("runtime_requirements_test", std::current_exception()); }
    if (!root.empty())
    {
        std::error_code code;
        std::filesystem::remove_all(root, code);
        if (code)
        {
            auto cleanup = sessions::detail::exception_error("cleanup_runtime_requirements_test",
                std::filesystem::filesystem_error("remove_all", root, code));
            if (failure) failure->causes.push_back(std::move(cleanup));
            else failure = std::move(cleanup);
        }
    }
    if (failure) { std::cerr << nlohmann::json(*failure).dump() << '\n'; return 1; }
    std::cout << "runtime directory settings tests passed\n";
    return 0;
}

