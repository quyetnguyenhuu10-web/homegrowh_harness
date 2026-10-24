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
    void validate_wire(account_sandbox::network_access mode, bool host_loopback = false)
    {
        const auto bytes = account_sandbox::detail::filesystem_specification(
            fs::path(L"C:\\fixture"), {}, mode, {}, false, host_loopback);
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
        const auto allow_offset = get16(bytes, egress_vt + 6);
        require((allow_offset != 0) == host_loopback,
            "PSEC loopback egress exception presence does not match request");
        const auto deny_offset = get16(bytes, egress_vt + 8);
        require((deny_offset != 0) == (host_loopback
            && mode == account_sandbox::network_access::internet_client),
            "PSEC Internet+loopback needs private LAN egress denial");
        if (deny_offset) {
            const auto slot = egress_obj + deny_offset;
            const auto denies = slot + get32(bytes, slot);
            require(get32(bytes, denies) == 1, "Expected one private-destination deny rule");
            const auto endpoint_slot = denies + 4;
            const auto endpoint = endpoint_slot + get32(bytes, endpoint_slot);
            const auto endpoint_vt = endpoint - get32(bytes, endpoint);
            const auto destinations_slot = endpoint + get16(bytes, endpoint_vt + 4);
            const auto destinations = destinations_slot + get32(bytes, destinations_slot);
            require(get32(bytes, destinations) == 14,
                "Expected explicitly denied private/local address ranges");
        }
        if (host_loopback) {
            const auto slot = egress_obj + allow_offset;
            const auto allow = slot + get32(bytes, slot);
            require(get32(bytes, allow) == 1, "Expected one PSEC loopback endpoint rule");
            const auto endpoint_slot = allow + 4;
            const auto endpoint = endpoint_slot + get32(bytes, endpoint_slot);
            const auto endpoint_vt = endpoint - get32(bytes, endpoint);
            const auto destinations_slot = endpoint + get16(bytes, endpoint_vt + 4);
            const auto destinations = destinations_slot + get32(bytes, destinations_slot);
            require(get32(bytes, destinations) == 2,
                "PSEC loopback policy must limit to exact IPv4 and IPv6 destinations");
            for (int i = 0; i < 2; ++i) {
                const auto dest_slot = destinations + 4 + i * 4;
                const auto destination = dest_slot + get32(bytes, dest_slot);
                const auto destination_vt = destination - get32(bytes, destination);
                const auto subnet_slot = destination + get16(bytes, destination_vt + 4);
                const auto subnet = subnet_slot + get32(bytes, subnet_slot);
                const auto subnet_vt = subnet - get32(bytes, subnet);
                const auto text_slot = subnet + get16(bytes, subnet_vt + 4);
                const auto text_start = text_slot + get32(bytes, text_slot);
                const auto size = get32(bytes, text_start);
                const auto address = std::string(reinterpret_cast<const char*>(
                    bytes.data() + text_start + 4), size);
                const auto prefix = std::to_integer<unsigned>(bytes.at(
                    subnet + get16(bytes, subnet_vt + 6)));
                require(address == (i == 0 ? "127.0.0.1" : "::1")
                    && prefix == (i == 0 ? 32U : 128U),
                    "PSEC endpoint destination is wider than loopback");
            }
            const auto peer_slot = network_obj + get16(bytes, network_vt + 8);
            const auto peer = peer_slot + get32(bytes, peer_slot);
            const auto size = get32(bytes, peer);
            require(size == 12 && std::string(reinterpret_cast<const char*>(
                bytes.data() + peer + 4), size) == "MXC-Loopback",
                "PSEC host loopback peer sentinel is wrong");
        }
        const auto capability = get16(bytes, vt + 6);
        require((capability == 0) == (mode == account_sandbox::network_access::none && !host_loopback),
            "PSEC internet capability presence does not match mode");
        if (capability) {
            const auto slot = root + capability;
            const auto str = slot + get32(bytes, slot);
            const auto len = get32(bytes, str);
            std::string expected = mode == account_sandbox::network_access::internet_client
                ? "internetClient" : "";
            if (host_loopback) {
                if (!expected.empty()) expected += ',';
                expected += "privateNetworkClientServer,networkLoopback";
            }
            require(std::string(reinterpret_cast<const char*>(bytes.data() + str + 4), len)
                == expected, "PSEC network capabilities do not match explicit choices");
        }
    }

    int tcp_connect(const wchar_t* ip = L"1.1.1.1", std::uint16_t port = 443)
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
        address.sin_port = htons(port);
        // Direct public IP, so DNS itself does not affect the result.
        InetPtonW(AF_INET, ip, &address.sin_addr);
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
        if ((argc == 3 || argc == 5) && std::wstring_view(argv[1]) == L"--probe")
        {
            std::ofstream result(argv[2], std::ios::binary | std::ios::trunc);
            const bool local = argc == 5 && (std::wstring_view(argv[3]) == L"--local"
                || std::wstring_view(argv[3]) == L"--local-alt");
            if (argc == 5 && !local) return 6;
            result << (local ? tcp_connect(std::wstring_view(argv[3]) == L"--local-alt"
                ? L"127.0.0.2" : L"127.0.0.1", static_cast<std::uint16_t>(
                std::stoul(argv[4]))) : tcp_connect());
            return result ? 0 : 2;
        }
        if ((argc == 3 || argc == 5) && std::wstring_view(argv[1]) == L"--probe-parent")
        {
            wchar_t image[32768]{};
            const DWORD length = GetModuleFileNameW(nullptr, image, std::size(image));
            if (!length || length >= std::size(image)) return 3;
            const std::wstring line = L"\"" + std::wstring(image, length)
                + L"\" --probe \"" + std::wstring(argv[2]) + L"\""
                + (argc == 5 ? L" " + std::wstring(argv[3]) + L" " + std::wstring(argv[4]) : L"");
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
        validate_wire(network_access::none, true);
        validate_wire(network_access::internet_client, true);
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
        WSADATA socket_info{};
        require(WSAStartup(MAKEWORD(2, 2), &socket_info) == 0,
            "Loopback fixture could not start Winsock");
        SOCKET listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        require(listener != INVALID_SOCKET, "Loopback fixture could not allocate listener");
        struct close_listener {
            SOCKET socket;
            ~close_listener() { closesocket(socket); WSACleanup(); }
        } owned_listener{listener};
        sockaddr_in local{};
        local.sin_family = AF_INET;
        local.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        local.sin_port = 0;
        require(bind(listener, reinterpret_cast<sockaddr*>(&local), sizeof(local)) == 0
            && listen(listener, SOMAXCONN) == 0, "Loopback listener failed");
        int local_size = sizeof(local);
        require(getsockname(listener, reinterpret_cast<sockaddr*>(&local), &local_size) == 0,
            "Loopback listener port discovery failed");
        const auto local_port = std::to_wstring(ntohs(local.sin_port));
        SOCKET alternate_listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        require(alternate_listener != INVALID_SOCKET, "Alternate loopback socket failed");
        struct close_alternate { SOCKET socket; ~close_alternate() { closesocket(socket); } }
            owned_alternate{alternate_listener};
        sockaddr_in alternate = local;
        require(InetPtonW(AF_INET, L"127.0.0.2", &alternate.sin_addr) == 1
            && bind(alternate_listener, reinterpret_cast<sockaddr*>(&alternate), sizeof(alternate)) == 0
            && listen(alternate_listener, SOMAXCONN) == 0,
            "Alternate localhost address must be available for strict-loopback probe");

        for (auto mode : {network_access::none, network_access::internet_client})
        for (bool allow_loopback : {false, true})
        for (bool descendant : {false, true})
        {
            const auto output = fixture / (L"loopback_" + std::to_wstring(static_cast<unsigned>(mode))
                + L"_" + std::to_wstring(allow_loopback) + L"_" + std::to_wstring(descendant) + L".txt");
            account_sandbox::native_request req;
            req.workspace = fixture;
            req.executable = executable;
            req.arguments = {descendant ? L"--probe-parent" : L"--probe",
                output.wstring(), L"--local", local_port};
            req.read_only_paths = {executable.parent_path(), fs::path(windows)};
            req.network = mode;
            req.host_loopback = allow_loopback;
            const auto run = account_sandbox::run_native(req);
            if (!run) std::cerr << "PSEC_LOOPBACK_CHILD_ERROR="
                << (run.error ? nlohmann::json(*run.error).dump() : run.message) << '\n';
            require(bool(run), "PSEC loopback probe process failed");
            const auto actual = std::stoi(contents(output));
            std::cout << "PSEC_LOOPBACK_" << (allow_loopback ? "ALLOW" : "DENY")
                << "_INTERNET_" << (mode == network_access::internet_client ? "ON" : "OFF")
                << (descendant ? "_DESCENDANT" : "_DIRECT") << "_STATUS=" << actual << '\n';
            require((actual == 1) == allow_loopback,
                "PSEC loopback connectivity does not match independent host_loopback permission");
            // Windows grants local loopback addresses as a class. Localhost
            // includes 127/8, which is separate from private LAN addressing.
            const auto alternate_output = fixture / (L"other_loopback_"
                + std::to_wstring(static_cast<unsigned>(mode)) + L"_"
                + std::to_wstring(allow_loopback) + L"_"
                + std::to_wstring(descendant) + L".txt");
            req.arguments = {descendant ? L"--probe-parent" : L"--probe",
                alternate_output.wstring(), L"--local-alt", local_port};
            const auto alternate_run = account_sandbox::run_native(req);
            require(bool(alternate_run), "Alternate localhost probe process failed");
            const auto alternate_actual = std::stoi(contents(alternate_output));
            std::cout << "PSEC_ALT_LOOPBACK_STATUS=" << alternate_actual << '\n';
            require((alternate_actual == 1) == allow_loopback,
                "PSEC localhost capability did not enforce an alternate 127/8 address");
        }

        const auto host_connection = tcp_connect();
        if (host_connection != 1) {
            std::cout << "PSEC_LOOPBACK_LIVE=PASS INTERNET_LIVE=NOT_RUN"
                         " (host cannot connect to 1.1.1.1:443, status=" << host_connection << ")\n";
            return 0;
        }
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
