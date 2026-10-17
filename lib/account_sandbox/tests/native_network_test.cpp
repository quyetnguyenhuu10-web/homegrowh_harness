#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <Windows.h>
#include <account_sandbox>
#include "windows/policy/native_policy.h"
#include "windows/policy/specification.h"

#include <array>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    namespace fs = std::filesystem;
    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }
    std::uint16_t get16(const std::vector<std::byte>& bytes, std::size_t i)
    {
        return std::to_integer<std::uint16_t>(bytes.at(i))
            | std::to_integer<std::uint16_t>(bytes.at(i+1)) << 8;
    }
    std::uint32_t get32(const std::vector<std::byte>& bytes, std::size_t i)
    {
        return std::uint32_t(get16(bytes, i)) | std::uint32_t(get16(bytes, i+2)) << 16;
    }
    void validate_wire(account_sandbox::network_access mode)
    {
        const auto bytes = account_sandbox::detail::filesystem_specification(
            fs::path(L"C:\\fixture"), {}, mode);
        require(bytes.at(4) == std::byte('P') && bytes.at(5) == std::byte('S')
            && bytes.at(6) == std::byte('E') && bytes.at(7) == std::byte('C'),
            "PSEC FlatBuffers identifier incorrect");
        const auto root = get32(bytes, 0);
        const auto vt = root - get32(bytes, root);
        require(get16(bytes, vt) == 20, "PSEC root vtable size incorrect");
        const auto network = root + get16(bytes, vt + 18);
        const auto network_obj = network + get32(bytes, network);
        const auto network_vt = network_obj - get32(bytes, network_obj);
        const auto egress = network_obj + get16(bytes, network_vt + 6);
        const auto egress_obj = egress + get32(bytes, egress);
        const auto egress_vt = egress_obj - get32(bytes, egress_obj);
        const auto action = std::to_integer<unsigned>(bytes.at(
            egress_obj + get16(bytes, egress_vt + 4)));
        require(action == (mode == account_sandbox::network_access::none ? 0U : 1U),
            "PSEC network egress default does not match request");
        const auto capability = get16(bytes, vt + 6);
        require((capability == 0) == (mode == account_sandbox::network_access::none),
            "PSEC internet capability presence does not match mode");
        if (capability) {
            const auto slot = root + capability;
            const auto str = slot + get32(bytes, slot);
            const auto len = get32(bytes, str);
            require(len == 14 && std::string(reinterpret_cast<const char*>(bytes.data() + str + 4), len)
                == "internetClient", "PSEC internetClient capability is incorrect");
        }
    }

    int tcp_connect()
    {
        WSADATA info{};
        if (WSAStartup(MAKEWORD(2,2), &info)) return -1;
        SOCKET socket_handle = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (socket_handle == INVALID_SOCKET) { WSACleanup(); return -2; }
        u_long nonblocking = 1;
        if (ioctlsocket(socket_handle, FIONBIO, &nonblocking)) {
            closesocket(socket_handle); WSACleanup(); return -3;
        }
        sockaddr_in address{};
        address.sin_family = AF_INET;
        address.sin_port = htons(443);
        // Direct public IP, so DNS itself does not affect the result.
        InetPtonW(AF_INET, L"1.1.1.1", &address.sin_addr);
        const int status = connect(socket_handle, reinterpret_cast<sockaddr*>(&address), sizeof(address));
        int result = 0;
        if (status == SOCKET_ERROR) {
            const int initial = WSAGetLastError();
            if (initial == WSAEWOULDBLOCK) {
                fd_set write_set{}, error_set{};
                FD_ZERO(&write_set); FD_SET(socket_handle, &write_set);
                FD_ZERO(&error_set); FD_SET(socket_handle, &error_set);
                timeval limit{3, 0};
                const int ready = select(0, nullptr, &write_set, &error_set, &limit);
                if (ready > 0) {
                    int error = 0; int size = sizeof(error);
                    result = getsockopt(socket_handle, SOL_SOCKET, SO_ERROR,
                        reinterpret_cast<char*>(&error), &size) == 0 && error == 0 ? 1 : -4;
                } else result = ready == 0 ? 0 : -5;
            } else result = -initial;
        } else result = 1;
        closesocket(socket_handle);
        WSACleanup();
        return result;
    }

    std::string contents(const fs::path& filename)
    {
        std::ifstream stream(filename, std::ios::binary);
        return {std::istreambuf_iterator<char>(stream), std::istreambuf_iterator<char>()};
    }
}

int wmain(int argc, wchar_t** argv)
{
    try
    {
        using account_sandbox::network_access;
        if (argc == 3 && std::wstring_view(argv[1]) == L"--probe")
        {
            std::ofstream result(argv[2], std::ios::binary | std::ios::trunc);
            result << tcp_connect();
            return result ? 0 : 2;
        }
        if (argc == 3 && std::wstring_view(argv[1]) == L"--probe-parent")
        {
            wchar_t image[32768]{};
            const DWORD length = GetModuleFileNameW(nullptr, image, std::size(image));
            if (!length || length >= std::size(image)) return 3;
            const std::wstring line = L"\"" + std::wstring(image, length)
                + L"\" --probe \"" + std::wstring(argv[2]) + L"\"";
            std::vector<wchar_t> command(line.begin(), line.end());
            command.push_back(L'\0');
            STARTUPINFOW startup{};
            startup.cb = sizeof(startup);
            PROCESS_INFORMATION process{};
            if (!CreateProcessW(image, command.data(), nullptr, nullptr, FALSE,
                CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) return 4;
            const DWORD waited = WaitForSingleObject(process.hProcess, 12000);
            DWORD code = ~DWORD{0};
            const BOOL reported = GetExitCodeProcess(process.hProcess, &code);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            return waited == WAIT_OBJECT_0 && reported && code == 0 ? 0 : 5;
        }
        validate_wire(network_access::none);
        validate_wire(network_access::internet_client);
        bool rejected = false;
        try {
            (void)account_sandbox::detail::filesystem_specification(
                L"C:\\fixture", {}, static_cast<network_access>(99));
        } catch (const account_sandbox::ErrorException& e) {
            rejected = e.error().type == "invalid_argument";
        }
        require(rejected, "PSEC encoder silently accepted invalid network access");

        if (argc != 2 || std::wstring_view(argv[1]) != L"--live") {
            std::cout << "PSEC_NETWORK_WIRE=PASS LIVE_CONNECTIVITY=NOT_RUN"
                         " (use --live for real Windows networking)\n";
            return 0;
        }

        const auto host_connection = tcp_connect();
        if (host_connection != 1) {
            std::cout << "PSEC_NETWORK_WIRE=PASS LIVE_CONNECTIVITY=NOT_RUN"
                         " (host cannot connect to 1.1.1.1:443, status=" << host_connection << ")\n";
            return 0;
        }

        wchar_t image[32768]{};
        const DWORD size = GetModuleFileNameW(nullptr, image, std::size(image));
        require(size > 0 && size < std::size(image), "GetModuleFileNameW failed");
        const fs::path executable = image;
        const auto fixture = fs::temp_directory_path()
            / (L"hh_psec_network_" + std::to_wstring(GetCurrentProcessId()));
        require(fs::create_directory(fixture), "Network test needs a new disposable fixture");
        struct cleanup
        {
            fs::path path;
            ~cleanup() { std::error_code ignored; fs::remove_all(path, ignored); }
        } cleanup{fixture};
        wchar_t windows[32768]{};
        const DWORD windows_len = GetWindowsDirectoryW(windows, std::size(windows));
        require(windows_len > 0 && windows_len < std::size(windows), "GetWindowsDirectoryW failed");
        for (auto mode : {network_access::none, network_access::internet_client})
        {
            for (bool descendant : {false, true})
            {
                const auto output = fixture / (mode == network_access::none
                    ? (descendant ? L"deny_descendant.txt" : L"deny.txt")
                    : (descendant ? L"allow_descendant.txt" : L"allow.txt"));
                account_sandbox::native_request req;
                req.workspace = fixture;
                req.executable = executable;
                req.arguments = {descendant ? L"--probe-parent" : L"--probe", output.wstring()};
                req.read_only_paths = {executable.parent_path(), fs::path(windows)};
                req.network = mode;
                const auto run = account_sandbox::run_native(req);
                if (!run)
                    std::cerr << "PSEC_NETWORK_CHILD_ERROR="
                        << (run.error ? nlohmann::json(*run.error).dump() : run.message) << '\n';
                require(bool(run), "PSEC network probe process failed");
                const int actual = std::stoi(contents(output));
                std::cout << (mode == network_access::none ? "PSEC_DENY" : "PSEC_ALLOW")
                          << (descendant ? "_DESCENDANT" : "_DIRECT")
                          << "_CONNECT_STATUS=" << actual << '\n';
                require((actual == 1) == (mode == network_access::internet_client),
                    "PSEC native network mode did not enforce requested connectivity");
            }
        }
        std::cout << "PSEC_NETWORK_WIRE=PASS LIVE_CONNECTIVITY=PASS\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "PSEC_NETWORK_TEST_FAIL=" << e.what() << '\n';
        return 1;
    }
}
