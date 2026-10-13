#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <iostream>
#include <string>
int wmain(int argc, wchar_t** argv)
{
    if (argc != 2) return 2;
    const auto id = std::stoul(argv[1]);
    HANDLE thread = OpenThread(THREAD_TERMINATE | THREAD_QUERY_LIMITED_INFORMATION,
        FALSE, static_cast<DWORD>(id));
    if (!thread)
    {
        std::cout << "OPEN_THREAD_ERROR=" << GetLastError() << '\n';
        return 1;
    }
    const BOOL canceled = CancelSynchronousIo(thread);
    const DWORD error = canceled ? 0 : GetLastError();
    CloseHandle(thread);
    std::cout << "CANCEL_SYNCHRONOUS_IO=" << canceled
              << " ERROR=" << error << '\n';
    return canceled ? 0 : 1;
}
