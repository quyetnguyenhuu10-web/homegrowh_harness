#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "identity.h"
#include "error.h"

#include <bcrypt.h>
#include <sddl.h>

#include <array>
#include <cstdint>
#include <memory>
#include <string>
#include <utility>

namespace sandbox::detail::filesystem::windows
{
    namespace
    {
        struct local_free_deleter
        {
            void operator()(void* pointer) const noexcept
            {
                if (pointer != nullptr)
                    LocalFree(pointer);
            }
        };

        using local_memory = std::unique_ptr<void, local_free_deleter>;

        class sid_array
        {
        public:
            sid_array() = default;
            sid_array(PSID* values, DWORD count) noexcept
                : values_(values), count_(count) {}
            sid_array(const sid_array&) = delete;
            sid_array& operator=(const sid_array&) = delete;
            sid_array(sid_array&& other) noexcept
                : values_(std::exchange(other.values_, nullptr)),
                  count_(std::exchange(other.count_, 0)) {}
            sid_array& operator=(sid_array&& other) noexcept
            {
                if (this == &other) return *this;
                reset();
                values_ = std::exchange(other.values_, nullptr);
                count_ = std::exchange(other.count_, 0);
                return *this;
            }
            ~sid_array() { reset(); }

            [[nodiscard]] Result<PSID> at(DWORD index) const
            {
                if (index >= count_ || values_ == nullptr)
                {
                    return Result<PSID>::failure(sandbox::detail::make_error(
                        "capability_sid_at",
                        "out_of_range",
                        "capability SID index out of range",
                        {{"index", index}, {"count", count_}}));
                }
                PSID value = values_[index];
                return Result<PSID>::success(std::move(value));
            }

            [[nodiscard]] DWORD size() const noexcept { return count_; }

        private:
            void reset() noexcept
            {
                if (values_ == nullptr) return;
                for (DWORD index = 0; index < count_; ++index)
                {
                    if (values_[index] != nullptr)
                        LocalFree(values_[index]);
                }
                LocalFree(values_);
                values_ = nullptr;
                count_ = 0;
            }

            PSID* values_ = nullptr;
            DWORD count_ = 0;
        };

        struct derived_sid
        {
            sid_array groups;
            sid_array capabilities;

            [[nodiscard]] Result<PSID> value() const
            {
                if (capabilities.size() != 1)
                {
                    return Result<PSID>::failure(sandbox::detail::make_error(
                        "DeriveCapabilitySidsFromName",
                        "identity_error",
                        "Windows did not derive exactly one capability SID",
                        {{"capability_count", capabilities.size()}}));
                }
                return capabilities.at(0);
            }
        };

        using derive_capability_sids_fn = BOOL(WINAPI*)(
            LPCWSTR, PSID**, DWORD*, PSID**, DWORD*);

        std::wstring uppercase_path(const std::filesystem::path& path)
        {
            std::wstring value = path.native();
            if (!value.empty())
                CharUpperBuffW(value.data(), static_cast<DWORD>(value.size()));
            return value;
        }

        Result<std::string> utf8(std::wstring_view input)
        {
            if (input.empty())
            {
                std::string value;
                return Result<std::string>::success(std::move(value));
            }

            const int size = WideCharToMultiByte(
                CP_UTF8, WC_ERR_INVALID_CHARS, input.data(),
                static_cast<int>(input.size()), nullptr, 0, nullptr, nullptr);
            if (size <= 0)
                return Result<std::string>::failure(
                    win32_error("WideCharToMultiByte(size)", GetLastError()));

            std::string output(static_cast<std::size_t>(size), '\0');
            if (WideCharToMultiByte(
                    CP_UTF8, WC_ERR_INVALID_CHARS, input.data(),
                    static_cast<int>(input.size()), output.data(), size,
                    nullptr, nullptr) <= 0)
            {
                return Result<std::string>::failure(
                    win32_error("WideCharToMultiByte", GetLastError()));
            }
            return Result<std::string>::success(std::move(output));
        }

        Result<std::array<std::uint8_t, 32>> sha256(std::string_view input)
        {
            BCRYPT_ALG_HANDLE algorithm = nullptr;
            const NTSTATUS open_status = BCryptOpenAlgorithmProvider(
                &algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0);
            if (open_status < 0)
            {
                return Result<std::array<std::uint8_t, 32>>::failure(
                    sandbox::detail::make_error(
                        "BCryptOpenAlgorithmProvider",
                        "ntstatus_error",
                        "BCryptOpenAlgorithmProvider(SHA256) failed",
                        {{"status", static_cast<std::int64_t>(open_status)}}));
            }

            struct algorithm_guard
            {
                BCRYPT_ALG_HANDLE value = nullptr;
                ~algorithm_guard()
                {
                    if (value != nullptr)
                        BCryptCloseAlgorithmProvider(value, 0);
                }
            } guard{algorithm};

            std::array<std::uint8_t, 32> digest{};
            const NTSTATUS hash_status = BCryptHash(
                algorithm, nullptr, 0,
                reinterpret_cast<PUCHAR>(const_cast<char*>(input.data())),
                static_cast<ULONG>(input.size()), digest.data(),
                static_cast<ULONG>(digest.size()));
            if (hash_status < 0)
            {
                return Result<std::array<std::uint8_t, 32>>::failure(
                    sandbox::detail::make_error(
                        "BCryptHash",
                        "ntstatus_error",
                        "BCryptHash(SHA256) failed",
                        {{"status", static_cast<std::int64_t>(hash_status)}}));
            }
            return Result<std::array<std::uint8_t, 32>>::success(std::move(digest));
        }

        std::wstring hex(const std::array<std::uint8_t, 32>& digest)
        {
            constexpr wchar_t alphabet[] = L"0123456789ABCDEF";
            std::wstring output(digest.size() * 2, L'\0');
            for (std::size_t index = 0; index < digest.size(); ++index)
            {
                output[index * 2] = alphabet[digest[index] >> 4];
                output[index * 2 + 1] = alphabet[digest[index] & 0x0F];
            }
            return output;
        }

        Result<std::wstring> build_capability_name(
            const std::filesystem::path& canonical_path,
            filesystem_access access)
        {
            auto signature = utf8(capability_signature);
            if (signature.error)
                return Result<std::wstring>::failure(std::move(*signature.error));
            auto path_text = utf8(uppercase_path(canonical_path));
            if (path_text.error)
                return Result<std::wstring>::failure(std::move(*path_text.error));
            auto access_name = permission_name(access);
            if (access_name.error)
                return Result<std::wstring>::failure(std::move(*access_name.error));

            std::string material = std::move(*signature.value);
            material.push_back('\n');
            material += *path_text.value;
            material.push_back('\n');
            material += access == filesystem_access::read_write
                ? "read_modify"
                : std::string(*access_name.value);

            auto digest = sha256(material);
            if (digest.error)
                return Result<std::wstring>::failure(std::move(*digest.error));
            std::wstring name = std::wstring(capability_signature)
                + L"Filesystem" + hex(*digest.value);
            return Result<std::wstring>::success(std::move(name));
        }

        Result<derive_capability_sids_fn> derive_capability_sids_api()
        {
            HMODULE module = GetModuleHandleW(L"kernelbase.dll");
            if (module != nullptr)
            {
                if (auto* address = GetProcAddress(
                        module, "DeriveCapabilitySidsFromName"))
                {
                    auto function = reinterpret_cast<derive_capability_sids_fn>(address);
                    return Result<derive_capability_sids_fn>::success(std::move(function));
                }
            }

            module = LoadLibraryW(L"api-ms-win-security-base-l1-2-2.dll");
            if (module == nullptr)
            {
                return Result<derive_capability_sids_fn>::failure(
                    win32_error("LoadLibraryW(capability API set)", GetLastError()));
            }

            auto* address = GetProcAddress(module, "DeriveCapabilitySidsFromName");
            if (address == nullptr)
            {
                return Result<derive_capability_sids_fn>::failure(
                    win32_error(
                        "GetProcAddress(DeriveCapabilitySidsFromName)",
                        GetLastError()));
            }
            auto function = reinterpret_cast<derive_capability_sids_fn>(address);
            return Result<derive_capability_sids_fn>::success(std::move(function));
        }

        Result<derived_sid> derive_capability_sid(const std::wstring& name)
        {
            auto api = derive_capability_sids_api();
            if (api.error)
                return Result<derived_sid>::failure(std::move(*api.error));

            PSID* group_values = nullptr;
            PSID* capability_values = nullptr;
            DWORD group_count = 0;
            DWORD capability_count = 0;
            if (!(*api.value)(
                    name.c_str(), &group_values, &group_count,
                    &capability_values, &capability_count))
            {
                return Result<derived_sid>::failure(
                    win32_error("DeriveCapabilitySidsFromName", GetLastError()));
            }
            derived_sid result{
                sid_array(group_values, group_count),
                sid_array(capability_values, capability_count),
            };
            return Result<derived_sid>::success(std::move(result));
        }

        Result<std::wstring> sid_to_string(PSID sid)
        {
            LPWSTR raw = nullptr;
            if (!ConvertSidToStringSidW(sid, &raw))
            {
                return Result<std::wstring>::failure(
                    win32_error("ConvertSidToStringSidW", GetLastError()));
            }
            local_memory memory(raw);
            std::wstring value(raw);
            return Result<std::wstring>::success(std::move(value));
        }

        Result<std::vector<unsigned char>> copy_sid(PSID sid)
        {
            const DWORD size = GetLengthSid(sid);
            std::vector<unsigned char> bytes(size);
            if (!CopySid(size, bytes.data(), sid))
            {
                return Result<std::vector<unsigned char>>::failure(
                    win32_error("CopySid", GetLastError()));
            }
            return Result<std::vector<unsigned char>>::success(std::move(bytes));
        }
    }

    Result<std::filesystem::path> canonical_existing_path(
        const std::filesystem::path& input)
    {
        if (input.empty())
        {
            return Result<std::filesystem::path>::failure(
                sandbox::detail::make_error(
                    "canonical_existing_path",
                    "invalid_argument",
                    "sandbox registry path must not be empty"));
        }

        std::error_code error;
        const auto absolute = std::filesystem::absolute(input, error);
        if (error)
        {
            return Result<std::filesystem::path>::failure(
                sandbox::detail::make_system_error(
                    "std::filesystem::absolute", error, input));
        }

        const auto inspect_directory = [](const std::filesystem::path& path)
            -> Result<void>
        {
            const DWORD attributes = GetFileAttributesW(path.c_str());
            if (attributes == INVALID_FILE_ATTRIBUTES)
            {
                return Result<void>::failure(
                    win32_error("GetFileAttributesW", GetLastError(), path));
            }
            const bool reparse = (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
            if (reparse || (attributes & FILE_ATTRIBUTE_DIRECTORY) == 0)
            {
                return Result<void>::failure(sandbox::detail::make_error(
                    "inspect_filesystem_object",
                    "unsupported_path",
                    reparse ? "reparse points are not supported"
                            : "sandbox filesystem permissions require a directory",
                    {{"path", sandbox::detail::error_path_text(path)},
                     {"attributes", attributes},
                     {"reason", reparse ? "reparse_point" : "not_directory"}}));
            }
            return Result<void>::success();
        };

        auto current = absolute.root_path();
        auto inspected = inspect_directory(current);
        if (inspected.error)
            return Result<std::filesystem::path>::failure(std::move(*inspected.error));
        for (const auto& component : absolute.relative_path())
        {
            if (component.empty()) continue;
            current /= component;
            inspected = inspect_directory(current);
            if (inspected.error)
                return Result<std::filesystem::path>::failure(std::move(*inspected.error));
        }

        auto canonical = std::filesystem::canonical(input, error);
        if (error)
        {
            return Result<std::filesystem::path>::failure(
                sandbox::detail::make_system_error(
                    "std::filesystem::canonical", error, input));
        }
        canonical = canonical.lexically_normal();
        return Result<std::filesystem::path>::success(std::move(canonical));
    }

    Result<std::string_view> permission_name(filesystem_access value)
    {
        std::string_view name;
        switch (value)
        {
        case filesystem_access::read_only:
            name = "read_only";
            break;
        case filesystem_access::read_write:
            name = "read_write";
            break;
        default:
            return Result<std::string_view>::failure(sandbox::detail::make_error(
                "permission_name",
                "invalid_argument",
                "unknown sandbox permission"));
        }
        return Result<std::string_view>::success(std::move(name));
    }

    Result<capability_identity> derive_capability_identity(
        const std::filesystem::path& canonical_path,
        filesystem_access access)
    {
        auto name = build_capability_name(canonical_path, access);
        if (name.error)
            return Result<capability_identity>::failure(std::move(*name.error));
        auto derived = derive_capability_sid(*name.value);
        if (derived.error)
            return Result<capability_identity>::failure(std::move(*derived.error));
        auto sid = derived.value->value();
        if (sid.error)
            return Result<capability_identity>::failure(std::move(*sid.error));
        auto sid_string = sid_to_string(*sid.value);
        if (sid_string.error)
            return Result<capability_identity>::failure(std::move(*sid_string.error));
        auto sid_bytes = copy_sid(*sid.value);
        if (sid_bytes.error)
            return Result<capability_identity>::failure(std::move(*sid_bytes.error));

        capability_identity result{
            std::move(*name.value),
            std::move(*sid_string.value),
            std::move(*sid_bytes.value),
        };
        return Result<capability_identity>::success(std::move(result));
    }
}
