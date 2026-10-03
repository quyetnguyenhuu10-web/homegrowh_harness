#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <registry.h>

namespace sandbox::detail::filesystem::windows
{
    class acl_object final
    {
    public:
        explicit acl_object(const std::filesystem::path& path);
        acl_object(const acl_object&) = delete;
        acl_object& operator=(const acl_object&) = delete;
        ~acl_object();
        void inspect();
        void read();
        bool directory() const noexcept { return (information_.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0; }
        PACL dacl() const noexcept { return dacl_; }
        PSECURITY_DESCRIPTOR descriptor() const noexcept { return descriptor_; }
        std::optional<Error> close();
    private:
        const std::filesystem::path& path_;
        HANDLE handle_ = nullptr;
        BY_HANDLE_FILE_INFORMATION information_{};
        PSECURITY_DESCRIPTOR descriptor_ = nullptr;
        PACL dacl_ = nullptr;
    };
}


