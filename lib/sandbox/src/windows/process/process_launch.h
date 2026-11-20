#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <Windows.h>
#include <sandbox>

#include <array>
#include <chrono>
#include <memory>
#include <string>

namespace sandbox::detail::process::windows
{
struct attribute_list_deleter
{
    void operator()(void* value) const noexcept;
};

using unique_attribute_list = std::unique_ptr<void, attribute_list_deleter>;

class suspended_process_guard final
{
  public:
    suspended_process_guard(HANDLE process_handle, DWORD* cleanup_error) noexcept;
    suspended_process_guard(const suspended_process_guard&) = delete;
    suspended_process_guard& operator=(const suspended_process_guard&) = delete;
    ~suspended_process_guard();
    void release() noexcept;

  private:
    HANDLE process_ = nullptr;
    DWORD* cleanup_error_ = nullptr;
    bool active_ = true;
};

Error attach_suspended_cleanup_error(Error primary, DWORD cleanup_error);

Result<std::wstring> command_line(const process_request& request);
// Storage only: the Public owner applies security and inherited handles in order.
Result<unique_attribute_list> create_attribute_list();
Result<void> inherit_handles(LPPROC_THREAD_ATTRIBUTE_LIST attributes,
                             const std::array<HANDLE, 3>& inherited_handles);
DWORD timeout_value(std::chrono::milliseconds timeout);
} // namespace sandbox::detail::process::windows
