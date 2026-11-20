#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "run.capability.support_public.h"
#include "error/error.shared_leaf.h"
#include "windows/access/path.h"
#include "windows/resource.h"

#include <Windows.h>
#include <Sddl.h>
#include <bcrypt.h>

#include <algorithm>
#include <array>
#include <cwctype>
#include <filesystem>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace account_sandbox::detail
{
    namespace
    {
        struct local
        {
            void* raw = nullptr;
            explicit local(void* p) : raw(p) {}
            ~local() { if (raw && LocalFree(raw)) record_cleanup("LocalFree(capability)", GetLastError()); }
            local(const local&) = delete;
            local& operator=(const local&) = delete;
        };
        struct algorithm
        {
            BCRYPT_ALG_HANDLE raw = nullptr;
            ~algorithm()
            {
                if (raw)
                {
                    const auto status = BCryptCloseAlgorithmProvider(raw, 0);
                    if (!BCRYPT_SUCCESS(status)) record_cleanup("BCryptCloseAlgorithmProvider",
                        static_cast<DWORD>(status), "ntstatus");
                }
            }
        };
        void require(bool valid, const char* operation)
        {
            if (!valid) fail(operation);
        }
        void require_nt(LONG status, const char* operation)
        { if (!BCRYPT_SUCCESS(status)) nt_fail(operation, status); }
        std::wstring canonical_key(const std::filesystem::path& root)
        {
            const auto canonical = std::filesystem::canonical(root);
            std::wstring key = canonical.wstring();
            for (auto& character : key)
            {
                if (character == L'/') character = L'\\';
                character = std::towlower(character);
            }
            return key;
        }
        std::wstring hashed_name(const std::wstring& key)
        {
            algorithm hash;
            require_nt(BCryptOpenAlgorithmProvider(
                &hash.raw, BCRYPT_SHA256_ALGORITHM, nullptr, 0),
                "BCryptOpenAlgorithmProvider(SHA256)");
            std::array<UCHAR, 32> digest{};
            require_nt(BCryptHash(hash.raw, nullptr, 0,
                reinterpret_cast<PUCHAR>(const_cast<wchar_t*>(key.data())),
                static_cast<ULONG>(key.size() * sizeof(wchar_t)),
                digest.data(), static_cast<ULONG>(digest.size())),
                "BCryptHash(workspace path)");
            static constexpr wchar_t hex[] = L"0123456789abcdef";
            std::wstring result = L"cap-";
            for (const auto byte : digest)
            {
                result.push_back(hex[byte >> 4]);
                result.push_back(hex[byte & 15]);
            }
            result += L".sid";
            return result;
        }
        std::string new_sid()
        {
            std::array<unsigned int, 4> random{};
            require_nt(BCryptGenRandom(nullptr,
                reinterpret_cast<PUCHAR>(random.data()),
                static_cast<ULONG>(sizeof(random)),
                BCRYPT_USE_SYSTEM_PREFERRED_RNG), "BCryptGenRandom(capability)");
            return "S-1-5-21-" + std::to_string(random[0]) + "-" +
                std::to_string(random[1]) + "-" + std::to_string(random[2]) +
                "-" + std::to_string(random[3]);
        }
        bool valid_sid(const std::string& value)
        {
            if (value.size() < 8 || value.size() > 180) return false;
            for (const char ch : value)
                if ((ch < '0' || ch > '9') && ch != '-' && ch != 'S')
                    return false;
            std::wstring sid_literal(value.begin(), value.end());
            PSID sid = nullptr;
            if (!ConvertStringSidToSidW(sid_literal.c_str(), &sid)) return false;
            local released{sid};
            return IsValidSid(sid) != FALSE;
        }
        struct file_lock
        {
            HANDLE file;
            OVERLAPPED overlap{};
            explicit file_lock(HANDLE value) : file(value)
            {
                require(LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK, 0,
                    MAXDWORD, MAXDWORD, &overlap), "LockFileEx(capability store)");
            }
            ~file_lock() { if (!UnlockFileEx(file, 0, MAXDWORD, MAXDWORD, &overlap)) record_cleanup("UnlockFileEx(capability)", GetLastError()); }
        };
    }

    std::wstring load_or_create_workspace_cap_sid(
        const std::filesystem::path& private_store_directory,
        const std::filesystem::path& writable_root,
        const std::wstring& trusted_host_sid)
    {
        if (trusted_host_sid.empty() || !std::filesystem::is_directory(writable_root) ||
            !private_store_directory.is_absolute())
            invalid("Invalid workspace capability store arguments");
        const std::wstring workspace_key = canonical_key(writable_root);
        const auto canonical_store = std::filesystem::absolute(
            private_store_directory).lexically_normal();
        const auto lower_path = [](std::wstring value) {
            for (auto& c : value) c = std::towlower(c);
            return value;
        };
        if (lower_path(canonical_store.wstring()).starts_with(
                workspace_key + L"\\") || lower_path(canonical_store.wstring()) == workspace_key)
            invalid("Capability store cannot be inside writable workspace");

        // A fresh installation may have no private state root yet
        // (e.g. <repo>/sandbox_state/capabilities). Create only the single
        // immediate parent, after validating its existing ancestry. Never
        // recursively create an unchecked chain or follow a reparse point.
        const auto store_parent = canonical_store.parent_path();
        if (!std::filesystem::exists(store_parent))
        {
            inspected_path trusted_ancestor(store_parent.parent_path(), true);
            if (!CreateDirectoryW(store_parent.c_str(), nullptr) &&
                GetLastError() != ERROR_ALREADY_EXISTS)
                fail("CreateDirectoryW(capability store parent)", store_parent);
        }
        inspected_path parent(store_parent, true);
        std::unique_ptr<inspected_path> existing_store;
        if (std::filesystem::exists(canonical_store))
            existing_store = std::make_unique<inspected_path>(canonical_store, true);

        const std::wstring descriptor_text = L"D:P(A;;FA;;;" +
            trusted_host_sid + L")(A;;FA;;;SY)";
        PSECURITY_DESCRIPTOR security = nullptr;
        require(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor_text.c_str(), SDDL_REVISION_1, &security, nullptr),
            "ConvertStringSecurityDescriptorToSecurityDescriptorW(capability store)");
        local scoped_security{security};
        SECURITY_ATTRIBUTES attributes{sizeof(attributes), security, FALSE};

        if (!CreateDirectoryW(canonical_store.c_str(), &attributes))
        {
            require(GetLastError() == ERROR_ALREADY_EXISTS,
                "CreateDirectoryW(private capability store)");
            const DWORD flags = GetFileAttributesW(canonical_store.c_str());
            require(flags != INVALID_FILE_ATTRIBUTES &&
                (flags & FILE_ATTRIBUTE_DIRECTORY) &&
                !(flags & FILE_ATTRIBUTE_REPARSE_POINT),
                "Existing capability store must be a real directory");
            require(SetFileSecurityW(canonical_store.c_str(),
                DACL_SECURITY_INFORMATION, security),
                "SetFileSecurityW(private capability store)");
        }

        const auto file_path = canonical_store / hashed_name(workspace_key);
        handle file(CreateFileW(file_path.c_str(), GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE, &attributes, OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
        require(bool(file),
            "CreateFileW(persisted capability SID)");
        const DWORD file_attributes = GetFileAttributesW(file_path.c_str());
        require(file_attributes != INVALID_FILE_ATTRIBUTES &&
            !(file_attributes & FILE_ATTRIBUTE_REPARSE_POINT),
            "Persisted capability SID file cannot be a reparse point");
        file_lock locked(file.get());
        LARGE_INTEGER size{};
        require(GetFileSizeEx(file.get(), &size), "GetFileSizeEx(capability SID)");
        if (size.QuadPart < 0 || size.QuadPart >= 512) invalid("Invalid stored SID length", file_path);
        std::string content;
        if (size.QuadPart == 0)
        {
            content = "HHCAP01\n" + new_sid() + "\n";
            DWORD written = 0;
            require(WriteFile(file.get(), content.data(),
                static_cast<DWORD>(content.size()), &written, nullptr) &&
                written == content.size(), "WriteFile(capability SID)");
            require(FlushFileBuffers(file.get()), "FlushFileBuffers(capability SID)");
        }
        else
        {
            content.resize(static_cast<std::size_t>(size.QuadPart));
            DWORD read = 0;
            require(ReadFile(file.get(), content.data(),
                static_cast<DWORD>(content.size()), &read, nullptr) &&
                read == content.size(), "ReadFile(capability SID)");
        }
        if (!content.starts_with("HHCAP01\n") || !content.ends_with("\n") || content.size() < 9)
            invalid("Invalid persisted capability SID format", file_path);
        const std::string sid = content.substr(8, content.size() - 9);
        if (!valid_sid(sid)) invalid("Invalid persisted capability SID", file_path);
        return std::wstring(sid.begin(), sid.end());
    }
}
