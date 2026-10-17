#include <session_v2>
#include "session_internal.h"
namespace sessions_v2
{
    bool cancel_session(Session& session) noexcept
    {
        return session.data_ != nullptr && session.data_->cancel_source.request_stop();
    }

 }
