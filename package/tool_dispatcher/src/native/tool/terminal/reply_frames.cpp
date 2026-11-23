#include "reply_frames.h"

#include <algorithm>
#include <limits>
#include <stdexcept>
#include <utility>

namespace tool_dispatcher::native
{

message_hub::Result<std::string> send_terminal_reply(message_hub::Client& sender, const std::string& address,
                                                     const nlohmann::json& reply,
                                                     std::optional<std::string> delivery_address)
{
    const auto encoded = nlohmann::json::to_cbor(reply);
    if (encoded.size() > terminal_reply_max_bytes)
        throw std::length_error("Terminal reply exceeds 256 MiB");
    // Retain the existing wire representation for ordinary small replies.
    if (encoded.size() <= terminal_reply_chunk_bytes)
        return sender.send(address, encoded, delivery_address);

    const auto request_id = reply.at("request_id").get<std::string>();
    if (request_id.empty())
        throw std::invalid_argument("Terminal reply requires request_id");
    message_hub::Result<std::string> sent;
    for (std::size_t offset = 0, index = 0; offset < encoded.size(); ++index)
    {
        const auto size = (std::min)(terminal_reply_chunk_bytes, encoded.size() - offset);
        const bool final = offset + size == encoded.size();
        const nlohmann::json frame{
            {"terminal_reply_chunk", 1},
            {"request_id", request_id},
            {"index", index},
            {"total_bytes", encoded.size()},
            {"final", final},
            {"bytes", nlohmann::json::binary(std::vector<std::uint8_t>(encoded.begin() + offset,
                                                                       encoded.begin() + offset + size))}};
        const auto packet = nlohmann::json::to_cbor(frame);
        sent = sender.send(address, packet, final ? delivery_address : std::nullopt);
        if (!sent.ok())
            return sent;
        offset += size;
    }
    return sent; // The final message ID is used for shutdown delivery receipt.
}

TerminalReplyAssembler::TerminalReplyAssembler(std::string request_id) : request_id_(std::move(request_id)) {}

std::optional<nlohmann::json> TerminalReplyAssembler::accept(std::span<const std::uint8_t> payload)
{
    const auto frame = nlohmann::json::from_cbor(payload);
    if (!frame.is_object() || !frame.contains("terminal_reply_chunk"))
    {
        if (started_)
            throw std::runtime_error("Terminal reply multipart interrupted");
        return frame;
    }
    if (!frame.at("terminal_reply_chunk").is_number_integer() ||
        frame.at("terminal_reply_chunk").get<int>() != 1 || !frame.contains("bytes") ||
        !frame.at("bytes").is_binary() || !frame.contains("final") || !frame.at("final").is_boolean() ||
        frame.at("request_id") != request_id_)
        throw std::runtime_error("Terminal reply invalid multipart envelope");

    const auto index = frame.at("index").get<std::size_t>();
    const auto total = frame.at("total_bytes").get<std::size_t>();
    const auto& chunk = frame.at("bytes").get_binary();
    if (total <= terminal_reply_chunk_bytes || total > terminal_reply_max_bytes || index != next_index_ ||
        chunk.empty() || chunk.size() > terminal_reply_chunk_bytes || (started_ && total != total_bytes_) ||
        chunk.size() > total - data_.size())
        throw std::runtime_error("Terminal reply multipart sequence/size mismatch");
    if (!started_)
    {
        started_ = true;
        total_bytes_ = total;
        data_.reserve(total);
    }
    data_.insert(data_.end(), chunk.begin(), chunk.end());
    ++next_index_;
    const bool final = frame.at("final").get<bool>();
    if (final != (data_.size() == total_bytes_))
        throw std::runtime_error("Terminal reply multipart final/size mismatch");
    if (!final)
        return std::nullopt;
    auto result = nlohmann::json::from_cbor(data_);
    data_.clear();
    return result;
}

} // namespace tool_dispatcher::native
