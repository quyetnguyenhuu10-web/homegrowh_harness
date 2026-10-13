#pragma once

#include "session.h"

#include <exception>

namespace sessions_v2::detail
{
    struct SessionFailure final
    {
        std::exception_ptr exception;
        SessionState state = SessionState::closed;
    };
}
