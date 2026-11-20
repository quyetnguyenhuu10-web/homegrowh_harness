#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <sandbox>

#include <optional>
#include <vector>

namespace sandbox::detail::filesystem::windows
{
// The per-object ACL leaf owns its native handle, security descriptor,
// ACE inspection, DACL updates and their cleanup as one operation.
class acl_object final
{
  public:
    explicit acl_object(const std::filesystem::path& path) noexcept : path_(path) {}
    acl_object(const acl_object&) = delete;
    acl_object& operator=(const acl_object&) = delete;
    ~acl_object();

    [[nodiscard]] Result<void> open();
    [[nodiscard]] Result<void> inspect();
    [[nodiscard]] Result<void> read();
    [[nodiscard]] std::optional<Error> close();

    bool directory() const noexcept
    {
        return (information_.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    }
    PACL dacl() const noexcept { return dacl_; }
    PSECURITY_DESCRIPTOR descriptor() const noexcept { return descriptor_; }

  private:
    const std::filesystem::path& path_;
    HANDLE handle_ = nullptr;
    BY_HANDLE_FILE_INFORMATION information_{};
    PSECURITY_DESCRIPTOR descriptor_ = nullptr;
    PACL dacl_ = nullptr;
};

struct capability_ace
{
    PSID sid;
    ACCESS_MASK mask;
    BYTE flags;
    bool deny;
    bool basic;
};

[[nodiscard]] Result<std::optional<capability_ace>> read_capability_ace(const std::filesystem::path& path,
                                                                        void* raw);

[[nodiscard]] Result<bool> compatible_acl(const std::filesystem::path& path, PSID sid,
                                          filesystem_access access, bool directory);
[[nodiscard]] Result<bool> apply_object_acl(const std::filesystem::path& path, PSID sid,
                                            filesystem_access access, registry_mode mode);
[[nodiscard]] Result<bool> apply_traverse_acl(const std::filesystem::path& path, PSID sid,
                                              registry_mode mode);
[[nodiscard]] Result<bool> compatible_traverse_acl(const std::filesystem::path& path, PSID sid);
[[nodiscard]] Result<bool> revoke_acl(const std::filesystem::path& path, PSID sid);
} // namespace sandbox::detail::filesystem::windows
