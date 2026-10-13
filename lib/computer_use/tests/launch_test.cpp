#include <computer_use>

#define WIN32_LEAN_AND_MEAN
#include <Windows.h>

#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    void require(bool okay, const char* message)
    {
        if (!okay) throw std::runtime_error(message);
    }

    struct Handle final
    {
        HANDLE value;
        explicit Handle(HANDLE value) noexcept : value(value) {}
        ~Handle() { if (value) CloseHandle(value); }
    };
}

int main(int argc, char** argv)
{
    try
    {
        require(argc == 2, "Test fixture executable path is required");
        const auto path = std::filesystem::u8path(argv[1]);
        require(path.is_absolute(), "Test fixture must be absolute");
        const auto bytes = path.u8string();
        const std::string executable(reinterpret_cast<const char*>(bytes.data()), bytes.size());
        const auto launched = computer_use::launch_app({executable, {"ok"}, {}});
        if (!launched)
            throw std::runtime_error("CreateProcessW fixture error: " + nlohmann::json(*launched.error).dump());
        require(*launched.value != 0, "CreateProcessW did not return child PID");
        Handle process(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, *launched.value));
        require(process.value != nullptr, "Cannot inspect self-owned fixture process");
        require(WaitForSingleObject(process.value, 5000) == WAIT_OBJECT_0, "Child process did not finish");
        DWORD exit_code = 999;
        require(GetExitCodeProcess(process.value, &exit_code) != FALSE && exit_code == 0,
            "The launched fixture did not receive its expected argument");
        std::cout << "computer_use launch_app native process test passed\n";
        return 0;
    }
    catch (const std::exception& ex)
    {
        std::cerr << ex.what() << '\n';
        return 1;
    }
}
