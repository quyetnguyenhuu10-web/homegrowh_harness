#include "app_dispatch.public.h"

// The operating-system entry owns only the process entry boundary.
// The Public application controller owns native role routing and error policy.
int wmain(int argc, wchar_t** argv)
{
    return homegrowth::dispatch_application(argc, argv);
}
