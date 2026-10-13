#include "child_stdio.h"

namespace account_sandbox::detail
{
    child_stdio::child_stdio(const std::array<std::wstring, 4>& names)
    {
        SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
        for (unsigned i = 0; i < handles.size(); ++i)
        {
            if (names[i].empty() && i == 3) continue;
            if (!names[i].starts_with(L"\\\\.\\pipe\\HhSandbox.")) invalid("Invalid local stdio pipe name");
            const bool relayed_console = !names[3].empty() && i < 2;
            handles[i] = handle(CreateFileW(names[i].c_str(), i == 0 ? GENERIC_READ : i == 3 ? GENERIC_READ | GENERIC_WRITE : GENERIC_WRITE,
                0, &security, OPEN_EXISTING, i == 3 || relayed_console ? FILE_FLAG_OVERLAPPED : 0, nullptr));
            if (!handles[i]) {
                auto error = native_error("CreateFileW(runner stdio pipe)", GetLastError());
                error.data.push_back({{"stream_index", i}});
                throw ErrorException(std::move(error));
            }
        }
    }
}
