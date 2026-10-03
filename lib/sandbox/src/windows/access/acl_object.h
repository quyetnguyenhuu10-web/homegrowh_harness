#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include "../../access/registry.h"

namespace sandbox::detail::filesystem::windows
{
    class acl_object final
    {
    public:
        explicit acl_object(const std::filesystem::path& path) noexcept
            : path_(path) {}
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
}