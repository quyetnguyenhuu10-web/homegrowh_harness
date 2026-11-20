#include "event_forwarder.h"
#include "hub_error.h"
#include <error/error.shared_leaf.h>

#include <chrono>
#include <cstdint>
#include <stdexcept>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

namespace sessions_v2_runtime
{
namespace
{
sessions_v2::Error forwarding_error(std::exception_ptr error)
{
    try
    {
        std::rethrow_exception(error);
    }
    catch (const sessions_v2::ErrorException& failure)
    {
        return failure.error();
    }
    catch (const std::exception& exception)
    {
        return sessions_v2::detail::exception_error("forward_events", exception);
    }
    catch (...)
    {
        return {"session_runtime", "forward_events", "unknown_exception", "", {}, {}};
    }
}

std::vector<std::uint8_t> encode_event(const event_port::Event& event)
{
    nlohmann::json references = nlohmann::json::array();
    for (const event_port::Reference& reference : event.references)
    {
        references.push_back(nlohmann::json::array({reference.type, reference.value}));
    }

    const auto timestamp_ms =
        std::chrono::duration_cast<std::chrono::milliseconds>(event.timestamp.time_since_epoch()).count();

    nlohmann::json wire = nlohmann::json::array({event.sequence, timestamp_ms, event.package,
                                                 static_cast<std::uint8_t>(event.level), event.type,
                                                 std::move(references), event.data});

    return nlohmann::json::to_cbor(wire);
}
} // namespace

EventForwarder::EventForwarder(message_hub::Client& connection, std::string address,
                               std::string reply_address, sessions_v2::detail::EventPortCapabilities port)
    : port_(port), connection_(connection), address_(std::move(address)), reply_address_(std::move(reply_address))
{
}

EventForwarder::~EventForwarder() { stop(); }

void EventForwarder::start()
{
    if (started_)
        throw std::logic_error("event forwarder is already started");

    {
        std::lock_guard lock(delivery_mutex_);
        stopping_ = false;
        confirmed_.clear();
    }

    registration_.emplace(sessions_v2::detail::checked_port(port_, event_port::Register{"", {}}));
    started_ = true;
    thread_ = std::thread([this] { run(); });
}

void EventForwarder::stop() noexcept
{
    if (!started_)
        return;

    {
        std::lock_guard lock(delivery_mutex_);
        stopping_ = true;
    }
    delivery_ready_.notify_all();

    if (registration_.has_value())
    {
        try
        {
            sessions_v2::detail::checked_port(port_, event_port::Close{*registration_});
        }
        catch (...)
        {
            set_error(std::current_exception());
        }
    }

    if (thread_.joinable())
        thread_.join();

    registration_.reset();
    started_ = false;
}

void EventForwarder::delivered(const std::string& message_id)
{
    {
        std::lock_guard lock(delivery_mutex_);
        if (!stopping_)
            confirmed_.insert(message_id);
    }
    delivery_ready_.notify_one();
}

void EventForwarder::rethrow_if_failed() const
{
    std::exception_ptr error;
    {
        std::lock_guard lock(error_mutex_);
        error = error_;
    }

    if (error != nullptr)
        std::rethrow_exception(error);
}

void EventForwarder::run() noexcept
{
    try
    {
        for (;;)
        {
            auto read = port_.read_operation(event_port::Read{*registration_});
            if (read.error)
            {
                if (read.error->type == "registration_closed")
                    return;
                throw sessions_v2::ErrorException(
                    sessions_v2::detail::convert_error<sessions_v2::Error>(std::move(*read.error)));
            }
            const event_port::EventPtr event = std::move(*read.value);

            const bool diagnostic =
                event->package == "sessions_v2" &&
                (event->type == "request_payload" || event->type == "request_payload_failed");
            try
            {
                const std::vector<std::uint8_t> bytes = encode_event(*event);
                // ACK receipts return to the native client's already registered
                // command address. Business completion still belongs to EventPort.
                auto written = connection_.send(address_, bytes, reply_address_);
                if (!written.ok())
                {
                    throw sessions_v2::ErrorException(hub_error(*written.error));
                }
                // The Hub counts an ACK deadline from the moment a frame is
                // written. Sending an unbounded SSE burst can leave older
                // frames awaiting receive() for longer than that deadline,
                // even though the receiver is alive and draining in order.
                // Keep one unconfirmed event in flight; queued events stay in
                // their EventPort owner's buffer until that delivery is ACKed.
                std::unique_lock lock(delivery_mutex_);
                const std::string& id = *written.value;
                delivery_ready_.wait(lock, [this, &id] { return stopping_ || confirmed_.contains(id); });
                if (stopping_)
                    return;
                confirmed_.erase(id);
            }
            catch (...)
            {
                if (!diagnostic)
                    throw;
                // Diagnostic payload transport is not native authority.
                // Do not poison the command lane or retry/resend its body.
                if (event->type == "request_payload")
                {
                    try
                    {
                        (void)port_.emit_operation(
                            event_port::Emit{"sessions_v2",
                                             event_port::Level::warning,
                                             "request_payload_failed",
                                             {},
                                             {{"error", forwarding_error(std::current_exception())},
                                              {"turn_id", event->data.value("turn_id", nlohmann::json())},
                                              {"loop_id", event->data.value("loop_id", nlohmann::json())}}});
                    }
                    catch (...)
                    { /* Best-effort error reporting must not recurse. */
                    }
                }
            }
        }
    }
    catch (...)
    {
        set_error(std::current_exception());
        try
        {
            if (registration_.has_value())
                sessions_v2::detail::checked_port(port_, event_port::Close{*registration_});
        }
        catch (...)
        {
            set_error(std::current_exception());
        }
    }
}

void EventForwarder::set_error(std::exception_ptr error) noexcept
{
    std::lock_guard lock(error_mutex_);
    if (error_ == nullptr)
        error_ = std::move(error);
    else if (error != nullptr)
    {
        std::vector<sessions_v2::Error> causes;
        causes.emplace_back(forwarding_error(error_));
        causes.emplace_back(forwarding_error(std::move(error)));
        error_ = std::make_exception_ptr(
            sessions_v2::ErrorException(sessions_v2::Error{"session_runtime",
                                                           "forward_events",
                                                           "dependency_error",
                                                           "Event forwarding encountered multiple failures",
                                                           {},
                                                           std::move(causes)}));
    }
}
} // namespace sessions_v2_runtime
