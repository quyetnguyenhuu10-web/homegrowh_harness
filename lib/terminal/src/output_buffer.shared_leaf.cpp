#include "output_buffer.shared_leaf.h"
// @shared-leaf-reason: Independent asynchronous terminal output producers and cursor-based readers share one
// synchronized bounded byte buffer, preserving UTF-8 boundaries and offset identity.
// @shared-leaf-alternatives: A Public-owned copy would sever the live writer/reader byte cursor; duplicated
// buffering per platform would break cross-platform truncation and ANSI behavior.

#include <algorithm>
#include <regex>
#include <stdexcept>

namespace terminal::detail
{
namespace
{
std::string utf8_lossy(std::string_view bytes)
{
    std::string result;
    result.reserve(bytes.size());
    for (std::size_t i = 0; i < bytes.size();)
    {
        const auto lead = static_cast<unsigned char>(bytes[i]);
        const std::size_t count = lead < 128                    ? 1
                                  : lead >= 0xC2 && lead < 0xE0 ? 2
                                  : lead >= 0xE0 && lead < 0xF0 ? 3
                                  : lead >= 0xF0 && lead < 0xF5 ? 4
                                                                : 0;
        bool valid = count != 0 && i + count <= bytes.size();
        for (std::size_t j = 1; valid && j < count; ++j)
            valid = (static_cast<unsigned char>(bytes[i + j]) & 0xC0) == 0x80;
        if (valid && count >= 3)
        {
            const auto second = static_cast<unsigned char>(bytes[i + 1]);
            if ((lead == 0xE0 && second < 0xA0) || (lead == 0xED && second >= 0xA0) ||
                (lead == 0xF0 && second < 0x90) || (lead == 0xF4 && second >= 0x90))
                valid = false;
        }
        if (valid)
        {
            result.append(bytes.substr(i, count));
            i += count;
        }
        else
        {
            result += "\xEF\xBF\xBD";
            ++i;
        }
    }
    return result;
}
} // namespace

void output_buffer::append(std::string_view bytes)
{
    std::lock_guard lock(mutex_);
    if (finished_)
        throw std::logic_error("Terminal output stream is finished");
    if (bytes.size() >= capacity)
    {
        base_ += bytes_.size() + bytes.size() - capacity;
        bytes_.assign(bytes.substr(bytes.size() - capacity));
        return;
    }
    bytes_.append(bytes);
    if (bytes_.size() > capacity)
    {
        const auto removed = bytes_.size() - capacity;
        bytes_.erase(0, removed);
        base_ += removed;
    }
}

void output_buffer::finish()
{
    std::lock_guard lock(mutex_);
    finished_ = true;
}

nlohmann::json output_buffer::read(std::uint64_t cursor, std::size_t limit) const
{
    std::lock_guard lock(mutex_);
    if (limit < 4)
        throw std::invalid_argument("terminal read limit must be at least 4 bytes");
    const std::uint64_t end = base_ + bytes_.size();
    if (cursor > end)
        throw std::invalid_argument("terminal cursor is ahead of output");
    const bool truncated = cursor < base_;
    const auto offset = static_cast<std::size_t>((std::max)(cursor, base_) - base_);
    auto next = offset + (std::min)(limit, bytes_.size() - offset);
    // Keep a UTF-8 code point together across reads; cursor counts source bytes.
    if (next < bytes_.size())
        while (next > offset && (static_cast<unsigned char>(bytes_[next]) & 0xC0) == 0x80)
            --next;
    // Incomplete UTF-8 remains buffered until the next append or finish.
    if (!finished_ && next == bytes_.size() && next > offset)
    {
        auto lead = next - 1;
        while (lead > offset && (static_cast<unsigned char>(bytes_[lead]) & 0xC0) == 0x80)
            --lead;
        const auto byte = static_cast<unsigned char>(bytes_[lead]);
        const std::size_t expected = byte >= 0xC2 && byte < 0xE0   ? 2
                                     : byte >= 0xE0 && byte < 0xF0 ? 3
                                     : byte >= 0xF0 && byte < 0xF5 ? 4
                                                                   : 1;
        if (expected > next - lead)
            next = lead;
    }
    const auto raw = utf8_lossy(std::string_view(bytes_).substr(offset, next - offset));
    static const std::regex csi(R"(\x1b\[[0-?]*[ -/]*[@-~])");
    static const std::regex osc(R"(\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))");
    const std::string plain = std::regex_replace(std::regex_replace(raw, osc, ""), csi, "");
    return {{"output", plain},
            {"ansiOutput", raw},
            {"cursor", base_ + next},
            {"truncated", truncated},
            {"baseCursor", base_}};
}
} // namespace terminal::detail
