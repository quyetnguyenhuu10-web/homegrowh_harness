#include "delta_forwarder.h"
#include <algorithm>
#include <stdexcept>
#include <vector>

namespace tool_dispatcher_terminal
{
namespace
{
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
} // namespace
DeltaForwarder::DeltaForwarder(std::string endpoint, std::string address, std::string conversation_id)
    : address_(std::move(address)), conversation_id_(std::move(conversation_id))
{
    if (address_.empty() || address_.size() > 128 || conversation_id_.empty())
        throw std::invalid_argument("Invalid terminal delta destination");
    auto connected = message_hub::Client::connect(endpoint);
    if (!connected.ok())
        throw std::runtime_error("Unable to connect Desktop terminal delta hub: " + endpoint);
    connection_ = std::move(*connected.value);
    worker_ = std::thread([this] { run(); });
}
DeltaForwarder::~DeltaForwarder()
{
    try
    {
        close();
    }
    catch (...)
    {
    }
}
void DeltaForwarder::publish(const std::string& terminal_id, std::string_view bytes, bool completed) noexcept
{
    try
    {
        std::lock_guard lock(mutex_);
        if (closing_ || failure_)
            return;
        constexpr std::size_t chunk = 64 * 1024;
        for (std::size_t offset = 0; offset < bytes.size(); offset += chunk)
        {
            const auto count = (std::min)(chunk, bytes.size() - offset);
            pending_.push_back({{"conversationId", conversation_id_},
                                {"terminalId", terminal_id},
                                {"kind", "output"},
                                {"bytesBase64", base64(bytes.substr(offset, count))}});
        }
        if (completed)
            pending_.push_back({{"conversationId", conversation_id_},
                                {"terminalId", terminal_id},
                                {"kind", "completed"},
                                {"bytesBase64", ""}});
        wake_.notify_one();
    }
    catch (const std::exception& error)
    {
        std::lock_guard lock(mutex_);
        failure_ = error.what();
    }
    catch (...)
    {
        std::lock_guard lock(mutex_);
        failure_ = "Unable to enqueue terminal delta";
    }
}
void DeltaForwarder::run() noexcept
{
    try
    {
        for (;;)
        {
            nlohmann::json packet;
            {
                std::unique_lock lock(mutex_);
                wake_.wait(lock, [this] { return closing_ || !pending_.empty(); });
                if (pending_.empty())
                    return;
                packet = std::move(pending_.front());
                pending_.pop_front();
            }
            const auto encoded = packet.dump();
            const std::vector<std::uint8_t> bytes(encoded.begin(), encoded.end());
            auto sent = connection_->send(address_, bytes);
            if (!sent.ok())
                throw std::runtime_error("Desktop terminal delta Hub send failed");
        }
    }
    catch (const std::exception& error)
    {
        std::lock_guard lock(mutex_);
        failure_ = error.what();
    }
    catch (...)
    {
        std::lock_guard lock(mutex_);
        failure_ = "Unknown Desktop terminal delta forwarding failure";
    }
}
void DeltaForwarder::check() const
{
    std::lock_guard lock(mutex_);
    if (failure_)
        throw std::runtime_error(*failure_);
}
void DeltaForwarder::close()
{
    {
        std::lock_guard lock(mutex_);
        closing_ = true;
        wake_.notify_one();
    }
    if (worker_.joinable())
        worker_.join();
    check();
}
} // namespace tool_dispatcher_terminal
