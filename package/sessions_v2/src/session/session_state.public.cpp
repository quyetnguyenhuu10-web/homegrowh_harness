#include <session_v2>
#include "session_internal.h"
#include <utility>

namespace sessions_v2
{
    Session::Session(std::unique_ptr<detail::SessionData>&& data) noexcept
        : data_(std::move(data))
    {
    }

    Session::Session(Session&&) noexcept = default;
    Session& Session::operator=(Session&&) noexcept = default;
    Session::~Session() = default;

    SessionState Session::state() const noexcept
    {
        return data_ == nullptr ? SessionState::closed : data_->state.load();
    }

    bool Session::finished() const noexcept
    {
        return data_ != nullptr && data_->state == SessionState::finished;
    }

    bool Session::cancel_requested() const noexcept
    {
        return data_ != nullptr && data_->close_token.stop_requested();
    }

}
