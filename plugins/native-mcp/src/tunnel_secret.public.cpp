#include <secrets>
#include <nlohmann/json.hpp>
#include <Windows.h>
#include <aclapi.h>
#include <algorithm>
#include <cstdint>
#include <iostream>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace
{
    std::string utf8(const wchar_t* value)
    {
        if (value == nullptr || !*value) throw std::invalid_argument("Missing argument");
        const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value, -1,
            nullptr, 0, nullptr, nullptr);
        if (bytes <= 1 || bytes > 4096) throw std::invalid_argument("Invalid argument encoding");
        std::string result(static_cast<std::size_t>(bytes), '\0');
        if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value, -1,
            result.data(), bytes, nullptr, nullptr))
            throw std::invalid_argument("Cannot convert argument to UTF-8");
        result.pop_back(); // Discard the terminal NUL, not a credential byte.
        if (result.find_first_of("\r\n") != std::string::npos)
            throw std::invalid_argument("Invalid argument contents");
        return result;
    }

    struct HandleCloser
    {
        void operator()(void* handle) const noexcept
        {
            if (handle != nullptr && handle != INVALID_HANDLE_VALUE)
                CloseHandle(static_cast<HANDLE>(handle));
        }
    };
    using UniqueHandle = std::unique_ptr<void, HandleCloser>;

    void materialize_owner_only(const wchar_t* destination, std::string_view key)
    {
        HANDLE raw_token = nullptr;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token))
            throw std::runtime_error("Cannot open the current Windows user token");
        UniqueHandle token(raw_token);
        DWORD bytes = 0;
        GetTokenInformation(raw_token, TokenUser, nullptr, 0, &bytes);
        if (bytes == 0 || bytes > 65536)
            throw std::runtime_error("Invalid Windows token-user size");
        std::vector<std::uint8_t> token_bytes(bytes);
        if (!GetTokenInformation(raw_token, TokenUser, token_bytes.data(), bytes, &bytes))
            throw std::runtime_error("Cannot read Windows user SID");
        const auto* user = reinterpret_cast<const TOKEN_USER*>(token_bytes.data());
        DWORD acl_bytes = sizeof(ACL) + sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD)
            + GetLengthSid(user->User.Sid);
        std::vector<std::uint8_t> acl_bytes_storage(acl_bytes);
        auto* acl = reinterpret_cast<ACL*>(acl_bytes_storage.data());
        if (!InitializeAcl(acl, acl_bytes, ACL_REVISION) ||
            !AddAccessAllowedAce(acl, ACL_REVISION, FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                user->User.Sid))
            throw std::runtime_error("Cannot restrict temporary credential file ACL");
        SECURITY_DESCRIPTOR descriptor{};
        if (!InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
            !SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE))
            throw std::runtime_error("Cannot apply temporary credential file ACL");
        SECURITY_ATTRIBUTES attrs{sizeof(attrs), &descriptor, FALSE};
        HANDLE raw_file = CreateFileW(destination, GENERIC_WRITE, FILE_SHARE_READ, &attrs,
            CREATE_NEW, FILE_ATTRIBUTE_TEMPORARY, nullptr);
        if (raw_file == INVALID_HANDLE_VALUE)
            throw std::runtime_error("Cannot create private one-shot credential file");
        UniqueHandle file(raw_file);
        DWORD written = 0;
        if (key.size() > (std::numeric_limits<DWORD>::max)() ||
            !WriteFile(raw_file, key.data(), static_cast<DWORD>(key.size()), &written, nullptr) ||
            written != key.size() || !FlushFileBuffers(raw_file))
        {
            file.reset();
            DeleteFileW(destination);
            throw std::runtime_error("Cannot write one-shot tunnel credential");
        }
    }

    bool valid_tunnel_id(std::string_view id)
    {
        constexpr std::string_view prefix = "tunnel_";
        if (id.size() != prefix.size() + 32 || id.substr(0, prefix.size()) != prefix)
            return false;
        return std::all_of(id.begin() + static_cast<std::ptrdiff_t>(prefix.size()), id.end(),
            [](char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); });
    }
}

int wmain(int argc, wchar_t** argv)
{
    // Never print the credential, JSON blob, file contents or OS error output.
    if (argc != 4 || !argv[1] || !argv[2] || !argv[3] || !argv[3][0]) {
        std::cerr << "Expected credential signature, tunnel ID, and private destination\n";
        return 2;
    }
    try {
        const std::string signature = utf8(argv[1]);
        const std::string expected_id = utf8(argv[2]);
        if (!valid_tunnel_id(expected_id))
            throw std::invalid_argument("Invalid expected tunnel ID");
        auto secret = secrets::resolve_secure(signature);
        if (!secret || !secret.value || secret.value->empty())
            throw std::runtime_error("Windows tunnel credential unavailable");
        // lib/secrets may contain a raw runtime API key under a dedicated
        // signature, or the legacy chatgpt-web JSON {apiKey,tunnelId} bundle.
        std::string key;
        const auto raw = secret.value->view();
        if (raw.front() == '{') {
            const auto saved = nlohmann::json::parse(raw);
            if (!saved.is_object() || saved.value("version", 0) != 1 ||
                !saved.contains("apiKey") || !saved["apiKey"].is_string() ||
                !saved.contains("tunnelId") || !saved["tunnelId"].is_string() ||
                saved["tunnelId"].get<std::string>() != expected_id)
                throw std::runtime_error("Stored credential tunnel ID mismatch");
            key = saved["apiKey"].get<std::string>();
        } else {
            key.assign(raw);
        }
        if (key.size() < 20 || key.size() > 4096 ||
            key.find_first_of("\r\n") != std::string::npos || key.find('\0') != std::string::npos)
            throw std::runtime_error("Invalid stored runtime key");
        materialize_owner_only(argv[3], key);
        SecureZeroMemory(key.data(), key.size());
        // The ID is not a credential. The runtime key never goes to stdout.
        std::cout << expected_id << '\n';
        return 0;
    } catch (const std::exception&) {
        std::cerr << "Failed to materialize the existing tunnel credential\n";
        return 1;
    }
}
