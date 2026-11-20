#include <event_port>

#include "mailbox/mailbox.h"
#include "registry/registry.h"
#include "error/error.shared_leaf.h"
#include "filter/matches.h"
#include "metadata/clock.h"
#include "metadata/sequence.h"
#include "validation/validate.h"

#include <string_view>
#include <utility>
#include <vector>

namespace event_port::detail
{
    // Public owns the adapter between the registration's storage and mailbox
    // leaf, so neither independent leaf needs to include the other.
    MailboxView mailbox_for(RegistrationState& state) noexcept
    {
        return {state.mutex, state.readable, state.writable, state.pending, state.closed};
    }

    // Construction needs private Event access; it belongs to the public layer
    // so independent leaves never depend on the public Event representation.
    struct EventAccess
    {
        static Result<EventPtr> make(
            std::uint64_t sequence,
            std::chrono::system_clock::time_point timestamp,
            Emit&& operation)
        {
            return guard<EventPtr>("make_event", [&]() -> Result<EventPtr>
            {
                return Result<EventPtr>::success(EventPtr(new Event(
                    sequence, timestamp, std::move(operation.package), operation.level,
                    std::move(operation.type), std::move(operation.references), std::move(operation.data))));
            });
        }
    };

    namespace
    {
        std::vector<std::pair<std::string_view, std::string_view>> reference_views(const References& references)
        {
            std::vector<std::pair<std::string_view, std::string_view>> views;
            views.reserve(references.size());
            for (const auto& reference : references)
                views.emplace_back(reference.type, reference.value);
            return views;
        }

        std::deque<std::pair<std::string, std::string>> take_filters(References&& references)
        {
            std::deque<std::pair<std::string, std::string>> filters;
            for (auto& reference : references)
                filters.emplace_back(std::move(reference.type), std::move(reference.value));
            return filters;
        }
    }

    Result<Registration> PortDispatch::apply(Register&& operation)
    {
        return guard<Registration>("register", [&]() -> Result<Registration>
        {
            const auto references = reference_views(operation.references);
            auto valid = validate_registration(references);
            if (valid.error)
                return Result<Registration>::failure(context_error(
                    "register", "validation_error", "Registration filter is invalid",
                    {{{"package", operation.package}}}, std::move(*valid.error)));

            auto active_registry = registry();
            if (active_registry.error)
                return Result<Registration>::failure(std::move(*active_registry.error));
            auto state = std::make_shared<RegistrationState>(
                std::move(operation.package), take_filters(std::move(operation.references)));
            auto added = active_registry.value->get().add(state);
            if (added.error)
                return Result<Registration>::failure(context_error(
                    "register", "dependency_error", "Registration could not be added",
                    {{{"package", state->package}}}, std::move(*added.error)));
            return Result<Registration>::success(Registration(std::move(state)));
        });
    }

    Result<EventPtr> PortDispatch::apply(Read&& operation)
    {
        return guard<EventPtr>("read", [&]() -> Result<EventPtr>
        {
            if (operation.registration.state_ == nullptr)
                return Result<EventPtr>::failure(Error{
                    "event_port", "read", "invalid_state", "Registration has been moved from",
                    {{{"state", "moved_from"}}}, {}});
            const auto state = operation.registration.state_;
            auto read = read_mailbox(mailbox_for(*state), state->package);
            if (read.error)
                return Result<EventPtr>::failure(std::move(*read.error));
            return Result<EventPtr>::success(std::static_pointer_cast<const Event>(std::move(*read.value)));
        });
    }

    Result<EventPtr> PortDispatch::apply(Emit&& operation)
    {
        return guard<EventPtr>("emit", [&]() -> Result<EventPtr>
        {
            const auto references = reference_views(operation.references);
            auto valid = validate_event(operation.package, operation.type, references);
            if (valid.error)
                return Result<EventPtr>::failure(context_error(
                    "emit", "validation_error", "Event is invalid",
                    {{{"package", operation.package}, {"type", operation.type}}}, std::move(*valid.error)));

            auto active_registry = registry();
            if (active_registry.error)
                return Result<EventPtr>::failure(std::move(*active_registry.error));
            const auto sequence = next_sequence();
            const auto timestamp = now();
            auto created = EventAccess::make(sequence, timestamp, std::move(operation));
            if (created.error)
                return Result<EventPtr>::failure(std::move(*created.error));

            const Event& event = **created.value;
            auto snapshot = active_registry.value->get().snapshot();
            auto delivered = snapshot.error
                ? Result<void>::failure(std::move(*snapshot.error))
                : guard<void>("publish", [&]() -> Result<void>
                {
                    const auto event_references = reference_views(event.references);
                    const std::shared_ptr<const void> payload = *created.value;
                    std::vector<Error> errors;
                    for (const auto& registration : *snapshot.value)
                    {
                        if (!matches(registration->package, registration->references, event.package, event_references))
                            continue;
                        auto result = deliver_mailbox(mailbox_for(*registration), payload);
                        if (result.error)
                        {
                            nlohmann::json filters = nlohmann::json::array();
                            for (const auto& reference : registration->references)
                                filters.push_back({{"type", reference.first}, {"value", reference.second}});
                            result.error->data.emplace_back(nlohmann::json{
                                {"registration_package", registration->package},
                                {"registration_references", std::move(filters)}, {"event_sequence", event.sequence}});
                            errors.emplace_back(std::move(*result.error));
                        }
                    }
                    if (errors.empty())
                        return Result<void>::success();
                    if (errors.size() == 1)
                        return Result<void>::failure(std::move(errors.front()));
                    return Result<void>::failure(Error{
                        "event_port", "publish", "dependency_error", "Event delivery failed for multiple registrations",
                        {{{"event_sequence", event.sequence}, {"failed_registrations", errors.size()}}}, std::move(errors)});
                });
            if (delivered.error)
                return Result<EventPtr>::failure(context_error(
                    "emit", "dependency_error", "Event could not be delivered to all matching registrations",
                    {{{"sequence", event.sequence}, {"package", event.package}, {"type", event.type}}},
                    std::move(*delivered.error)));
            return created;
        });
    }

    Result<void> PortDispatch::apply(Close&& operation)
    {
        return guard<void>("close", [&]() -> Result<void>
        {
            if (operation.registration.state_ == nullptr)
                return Result<void>::failure(Error{
                    "event_port", "close", "invalid_state", "Registration has been moved from",
                    {{{"state", "moved_from"}}}, {}});
            const auto state = operation.registration.state_;
            auto result = close_mailbox(mailbox_for(*state), false);
            if (result.error)
                return Result<void>::failure(context_error(
                    "close", "dependency_error", "Registration could not be closed",
                    {{{"package", state->package}}}, std::move(*result.error)));
            return result;
        });
    }
}

namespace event_port
{
Result<Registration> port(Register&& operation)
{
    return detail::PortDispatch::apply(std::move(operation));
}

Result<EventPtr> port(Read&& operation)
{
    return detail::PortDispatch::apply(std::move(operation));
}

Result<EventPtr> port(Emit&& operation)
{
    return detail::PortDispatch::apply(std::move(operation));
}

Result<void> port(Close&& operation)
{
    return detail::PortDispatch::apply(std::move(operation));
}

Registration::Registration(std::shared_ptr<detail::RegistrationState>&& state) noexcept
    : state_(std::move(state))
{
}

Registration::~Registration() { release(); }

Registration::Registration(Registration&& other) noexcept
    : state_(std::move(other.state_)), cleanup_error_(std::move(other.cleanup_error_))
{
    other.cleanup_error_.reset();
}

Registration& Registration::operator=(Registration&& other) noexcept
{
    if (this == &other)
    {
        return *this;
    }

    release();
    state_ = std::move(other.state_);
    if (other.cleanup_error_)
        record_cleanup_error(std::move(*other.cleanup_error_));
    other.cleanup_error_.reset();
    return *this;
}

const Error* Registration::cleanup_error() const noexcept
{
    return cleanup_error_ ? &*cleanup_error_ : nullptr;
}

void Registration::release() noexcept
{
    if (state_ == nullptr)
        return;

    auto result = detail::close_mailbox(detail::mailbox_for(*state_), true);
    if (result.error)
        record_cleanup_error(std::move(*result.error));
    state_.reset();
}

void Registration::record_cleanup_error(Error&& error) noexcept
{
    if (!cleanup_error_)
    {
        cleanup_error_.emplace(std::move(error));
        return;
    }

    std::vector<Error> causes;
    causes.emplace_back(std::move(*cleanup_error_));
    causes.emplace_back(std::move(error));
    cleanup_error_.emplace(Error{"event_port",
                                 "release_registration",
                                 "cleanup_error",
                                 "Multiple registration cleanup operations failed",
                                 {},
                                 std::move(causes)});
}
} // namespace event_port

// Event and Reference constructors are owned by the same public Port implementation.
namespace event_port
{
    Reference::Reference(std::string&& type, std::string&& value) noexcept
        : type(std::move(type)),
          value(std::move(value))
    {
    }

    Event::Event(
        std::uint64_t sequence,
        std::chrono::system_clock::time_point timestamp,
        std::string&& package,
        Level level,
        std::string&& type,
        References&& references,
        nlohmann::json&& data)
        : sequence(sequence),
          timestamp(timestamp),
          package(std::move(package)),
          level(level),
          type(std::move(type)),
          references(std::move(references)),
          data(std::move(data))
    {
    }
}
