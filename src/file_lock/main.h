#pragma once

namespace homegrowth
{
    // A single invocation serves newline-delimited JSON requests until
    // 'close' or stdin EOF. It does not share lock state with other calls.
    int file_lock_main(int argc, wchar_t** argv);
}
