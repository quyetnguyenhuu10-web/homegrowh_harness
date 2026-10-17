#pragma once
#include <Windows.h>
#include <memory>
#include <string>
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
inline constexpr DWORD desktop_full_access =
    DESKTOP_READOBJECTS | DESKTOP_CREATEWINDOW | DESKTOP_CREATEMENU |
    DESKTOP_HOOKCONTROL | DESKTOP_JOURNALRECORD | DESKTOP_JOURNALPLAYBACK |
    DESKTOP_ENUMERATE | DESKTOP_WRITEOBJECTS | DESKTOP_SWITCHDESKTOP |
    DELETE | READ_CONTROL | WRITE_DAC | WRITE_OWNER;
constexpr DWORD desktop_participant_access = desktop_full_access &
    ~(DELETE | WRITE_DAC | WRITE_OWNER);

struct private_desktop
{
    HDESK desk = nullptr;
    std::wstring name;
    private_desktop() = default;
    private_desktop(const private_desktop&) = delete;
    private_desktop& operator=(const private_desktop&) = delete;
    ~private_desktop() { if (desk && !CloseDesktop(desk)) record_cleanup("CloseDesktop", GetLastError()); }
};
std::unique_ptr<private_desktop> make_private_desktop(const std::wstring&, const std::wstring&, const std::wstring&, bool);
}
