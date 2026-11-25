#include "delta_forwarder.h"
#include "../runtime/hub_error.h"
#include <algorithm>
#include <atomic>
#include <functional>
#include <random>
#include <stdexcept>
#include <vector>

namespace sessions_v2_terminal
{
namespace
{
using namespace std::chrono_literals;
using Clock = std::chrono::steady_clock;
constexpr std::size_t chunk_bytes = 64 * 1024;
constexpr std::size_t capacity_bytes = 8 * 1024 * 1024;
constexpr std::size_t capacity_frames = 8192;
constexpr std::size_t high_bytes = 2 * 1024 * 1024;
constexpr std::size_t low_bytes = 512 * 1024;
constexpr std::size_t high_frames = 256;
constexpr std::size_t low_frames = 64;
constexpr auto stall_limit = 30s;
constexpr auto receipt_limit = 8s;

std::string base64(std::string_view input)
{
    static constexpr char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string result;
    result.reserve(((input.size() + 2) / 3) * 4);
    for (std::size_t i = 0; i < input.size(); i += 3)
    {
        const auto a = static_cast<unsigned char>(input[i]);
        const auto b = i + 1 < input.size() ? static_cast<unsigned char>(input[i + 1]) : 0;
        const auto c = i + 2 < input.size() ? static_cast<unsigned char>(input[i + 2]) : 0;
        result.push_back(digits[a >> 2]);
        result.push_back(digits[((a & 3) << 4) | (b >> 4)]);
        result.push_back(i + 1 < input.size() ? digits[((b & 15) << 2) | (c >> 6)] : '=');
        result.push_back(i + 2 < input.size() ? digits[c & 63] : '=');
    }
    return result;
}

[[noreturn]] void failure(const char* type, std::string message, const std::string& conversation,
                          std::vector<sessions_v2::Error> causes = {})
{
    throw sessions_v2::ErrorException(sessions_v2::Error{
        "terminal_runtime", "terminal_delta", type, message,
        {{{"conversationId", conversation}}}, std::move(causes)});
}

void require_hub(const message_hub::Error& error)
{
    throw sessions_v2::ErrorException(sessions_v2_runtime::hub_error(error));
}
} // namespace

DeltaForwarder::DeltaForwarder(std::string endpoint, std::string address, std::string conversation_id)
    : address_(std::move(address)), conversation_id_(std::move(conversation_id))
{
    if (address_.empty() || address_.size() > 128 || conversation_id_.empty())
        throw std::invalid_argument("Invalid terminal delta destination");
    auto connected = message_hub::Client::connect(endpoint);
    if (!connected.ok())
        require_hub(*connected.error);
    connection_ = std::move(*connected.value);
    // Each producer owns its receipt address; it never receives another producer's ACK.
    std::random_device random;
    static std::atomic<std::uint64_t> serial{0};
    receipt_address_ = "terminal.delta.receipt." + std::to_string(random()) + "." +
                       std::to_string(random()) + "." + std::to_string(++serial);
    auto registered = connection_->register_address(receipt_address_);
    if (!registered.ok())
        require_hub(*registered.error);
    receipt_handle_ = std::move(*registered.value);
    worker_ = std::thread([this] { run(); });
}

DeltaForwarder::~DeltaForwarder()
{
    try { close(); } catch (...) {}
}

void DeltaForwarder::fail(std::exception_ptr error) noexcept
{
    {
        std::lock_guard lock(mutex_);
        if (!failure_)
            failure_ = std::move(error);
    }
    wake_.notify_all();
}

void DeltaForwarder::enqueue(Frame frame)
{
    // Charge payload plus conservative metadata per original frame, including
    // the detached in-flight packet until its transport receipt arrives.
    const auto cost = frame.bytes.size() + frame.terminal_id.size() + 128;
    std::unique_lock lock(mutex_);
    if (!wake_.wait_for(lock, stall_limit, [&] {
            return failure_ || closing_ ||
                   (stats_.pending_frames < capacity_frames &&
                    cost <= capacity_bytes - stats_.pending_bytes);
        }))
    {
        lock.unlock();
        failure("capacity_timeout", "Terminal RAM queue remained full; producer cannot advance",
                conversation_id_);
    }
    if (failure_)
        std::rethrow_exception(failure_);
    if (closing_)
        failure("closed", "Terminal delta producer already closing", conversation_id_);
    pending_.push_back(std::move(frame));
    stats_.pending_bytes += cost;
    ++stats_.pending_frames;
    stats_.peak_bytes = (std::max)(stats_.peak_bytes, stats_.pending_bytes);
    if (stats_.pending_bytes >= high_bytes || stats_.pending_frames >= high_frames)
        stats_.congested = true;
    lock.unlock();
    wake_.notify_all();
}

void DeltaForwarder::publish(const std::string& terminal_id, std::string_view bytes, bool completed,
                             CompletionTimes completion_times)
{
    try
    {
        for (std::size_t offset = 0; offset < bytes.size(); offset += chunk_bytes)
            enqueue({terminal_id, std::string(bytes.substr(offset, chunk_bytes)), false, {}});
        if (completed)
        {
            constexpr std::int64_t max_safe_ms = 9007199254740991LL;
            if (completion_times && (completion_times->first <= 0 ||
                completion_times->second < completion_times->first || completion_times->second > max_safe_ms))
                completion_times.reset();
            enqueue({terminal_id, {}, true, completion_times});
        }
    }
    catch (...)
    {
        fail(std::current_exception());
        throw;
    }
}

void DeltaForwarder::run() noexcept
{
    try
    {
        unsigned healthy = 0;
        std::minstd_rand random(static_cast<unsigned>(std::hash<std::string>{}(receipt_address_)));
        for (;;)
        {
            Frame frame;
            std::size_t cost = 0, frames = 0;
            {
                std::unique_lock lock(mutex_);
                wake_.wait(lock, [&] { return closing_ || failure_ || !pending_.empty(); });
                if (failure_)
                    return;
                if (pending_.empty())
                    return;
                if (closing_deadline_ && Clock::now() >= *closing_deadline_)
                    failure("drain_timeout", "Terminal RAM queue did not drain before shutdown",
                            conversation_id_);
                const auto charge = [&](const Frame& item) {
                    cost += item.bytes.size() + item.terminal_id.size() + 128;
                    ++frames;
                };
                charge(pending_.front());
                frame = std::move(pending_.front());
                pending_.pop_front();
                // Fallback: coalesce ONLY contiguous output of the same terminal.
                // Never reorder commands, cross a completion, or merge a packet
                // whose acceptance is uncertain. Output wire stays unchanged.
                if (stats_.congested && !frame.completed)
                    while (!pending_.empty() && !pending_.front().completed &&
                           pending_.front().terminal_id == frame.terminal_id &&
                           pending_.front().bytes.size() <= chunk_bytes - frame.bytes.size())
                    {
                        charge(pending_.front());
                        frame.bytes.append(pending_.front().bytes);
                        pending_.pop_front();
                        ++stats_.coalesced;
                    }
            }
            auto packet = nlohmann::json{
                {"conversationId", conversation_id_}, {"terminalId", frame.terminal_id},
                {"kind", frame.completed ? "completed" : "output"},
                {"bytesBase64", base64(frame.bytes)}};
            if (frame.completed && frame.completion_times)
            {
                packet["startedAtMs"] = frame.completion_times->first;
                packet["finishedAtMs"] = frame.completion_times->second;
            }
            const auto encoded = packet.dump();
            const std::vector<std::uint8_t> bytes(encoded.begin(), encoded.end());
            const auto deadline = Clock::now() + stall_limit;
            unsigned attempt = 0;
            std::string message_id;
            for (;;)
            {
                {
                    std::lock_guard lock(mutex_);
                    if (failure_)
                        return;
                }
                auto sent = connection_->send(address_, bytes, receipt_address_);
                if (sent.ok())
                {
                    message_id = std::move(*sent.value);
                    break;
                }
                // The Hub explicitly rejects buffer_full BEFORE enqueue. Only
                // that outcome authorizes retry of the exact same packet.
                if (!sent.error || sent.error->source != "message_hub" ||
                    sent.error->operation != "send" || sent.error->type != "buffer_full")
                {
                    if (sent.error)
                        require_hub(*sent.error);
                    failure("protocol_error", "Missing terminal send result", conversation_id_);
                }
                healthy = 0;
                std::unique_lock lock(mutex_);
                stats_.congested = true;
                ++stats_.retries;
                const auto until = closing_deadline_ ? (std::min)(deadline, *closing_deadline_) : deadline;
                if (Clock::now() >= until)
                    failure("capacity_timeout", "Terminal Hub remained overloaded", conversation_id_,
                            {sessions_v2_runtime::hub_error(*sent.error)});
                // Exponential backoff with bounded jitter avoids a synchronized
                // retry storm across independent conversations.
                const auto upper = (std::min)(250u, 5u << (std::min)(attempt++, 6u));
                const auto delay = std::chrono::milliseconds(upper / 2 + random() % (upper / 2 + 1));
                wake_.wait_until(lock, (std::min)(until, Clock::now() + delay),
                                 [&] { return static_cast<bool>(failure_); });
            }
            // One transport credit per producer. "accepted" only means queued;
            // "delivered" is a Hub ACK, NOT Chat persistence or producer drain.
            // No automatic replay on missing/ambiguous receipts.
            const auto receipt_deadline = Clock::now() + receipt_limit;
            bool accepted = false, delivered = false;
            while (!accepted || !delivered)
            {
                const auto left = std::chrono::duration_cast<std::chrono::milliseconds>(
                    receipt_deadline - Clock::now()).count();
                if (left <= 0)
                    failure("delivery_unconfirmed", "Terminal Hub delivery was not confirmed", conversation_id_);
                auto receipt = connection_->receive(receipt_handle_, left);
                if (!receipt.ok())
                    failure("delivery_unconfirmed", "Terminal Hub delivery was not confirmed",
                            conversation_id_, {sessions_v2_runtime::hub_error(*receipt.error)});
                const auto& r = *receipt.value;
                if (r.kind != message_hub::MessageKind::receipt || r.message_id != message_id ||
                    r.address != receipt_address_)
                    failure("protocol_error", "Uncorrelated terminal delivery receipt", conversation_id_);
                if (r.status == "accepted")
                    accepted = true;
                else if (r.status == "delivered")
                    delivered = true;
                else
                    failure("delivery_unconfirmed", "Terminal Hub delivery ended without confirmation: " +
                            r.status, conversation_id_);
            }
            {
                std::lock_guard lock(mutex_);
                stats_.pending_bytes -= cost;
                stats_.pending_frames -= frames;
                if (stats_.congested)
                {
                    if (stats_.pending_bytes <= low_bytes && stats_.pending_frames <= low_frames)
                    {
                        // Drain to low watermark, then require a healthy streak.
                        // An empty queue already proves local catch-up.
                        if (++healthy >= 16 || stats_.pending_frames == 0)
                        {
                            stats_.congested = false;
                            ++stats_.recoveries;
                            healthy = 0;
                        }
                    }
                    else
                        healthy = 0;
                }
            }
            wake_.notify_all();
        }
    }
    catch (...)
    {
        fail(std::current_exception());
    }
}

DeltaForwarder::Stats DeltaForwarder::stats() const
{
    std::lock_guard lock(mutex_);
    return stats_;
}

void DeltaForwarder::check() const
{
    std::lock_guard lock(mutex_);
    if (failure_)
        std::rethrow_exception(failure_);
}

void DeltaForwarder::close()
{
    {
        std::lock_guard lock(mutex_);
        if (!closing_)
        {
            closing_ = true;
            closing_deadline_ = Clock::now() + stall_limit;
        }
    }
    wake_.notify_all();
    if (worker_.joinable())
        worker_.join();
    check();
}
} // namespace sessions_v2_terminal
