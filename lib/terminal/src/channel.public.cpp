#include <terminal>
#include "native_channel.h"
#include "channel_frame.h"
#include "terminal_identity.h"
#include <utility>

namespace terminal
{
struct channel::resource
{
    detail::native_channel native;
    explicit resource(detail::native_channel&& value) noexcept : native(std::move(value)) {}
};
channel::channel() noexcept = default;
channel::channel(std::unique_ptr<resource>&& handle) noexcept : resource_(std::move(handle)) {}
channel::~channel() = default;
channel::channel(channel&&) noexcept = default;
channel& channel::operator=(channel&&) noexcept = default;

channel channel::listen(const std::string& name, channel_scope scope)
{
    return channel(std::make_unique<resource>(detail::native_channel::listen(name, scope)));
}
channel channel::connect(const std::string& name, std::uint64_t owner_pid, channel_scope scope)
{
    return channel(std::make_unique<resource>(detail::native_channel::connect(name, owner_pid, scope)));
}
channel channel::accept()
{
    if (!resource_)
        throw std::logic_error("terminal channel is not a listener");
    return channel(std::make_unique<resource>(resource_->native.accept()));
}
nlohmann::json channel::receive()
{
    if (!resource_)
        throw std::logic_error("terminal channel is closed");
    return detail::receive_frame(resource_->native.get());
}
void channel::send(const nlohmann::json& message)
{
    if (!resource_)
        throw std::logic_error("terminal channel is closed");
    detail::send_frame(resource_->native.get(), message);
}
nlohmann::json request(const std::string& terminal_id, const nlohmann::json& command)
{
    const auto identity = detail::parse_terminal_id(terminal_id);
    auto native =
        detail::native_channel::connect(identity.endpoint, identity.owner_pid, channel_scope::appcontainer);
    detail::send_frame(native.get(), command);
    return detail::receive_frame(native.get());
}
} // namespace terminal
