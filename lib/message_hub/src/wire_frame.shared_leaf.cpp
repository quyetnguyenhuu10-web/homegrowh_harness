#include "wire_frame.shared_leaf.h"
// @shared-leaf-reason: Sender and receiver transport leaves independently require one deterministic binary
// frame encoder/decoder with identical size bounds, version and recursive Error fields.
// @shared-leaf-alternatives: Duplicated codecs could diverge on wire version or six-field error causes;
// Public-only conversion would force private transport leaves to depend on orchestration.
#include <bit>
#include <stdexcept>

namespace message_hub::detail
{
namespace
{
Error codec_error(const char* operation, const char* type, std::string message)
{
    return {"message_hub", operation, type, std::move(message), {}, {}};
}
struct Writer
{
    Bytes bytes;
    void number(std::uint64_t value, unsigned count)
    {
        for (unsigned i = 0; i < count; ++i)
            bytes.push_back(static_cast<std::uint8_t>(value >> (i * 8)));
    }
    void text(const std::string& value)
    {
        if (value.size() > max_frame_bytes)
            throw std::runtime_error("Text too large");
        number(value.size(), 4);
        bytes.insert(bytes.end(), value.begin(), value.end());
    }
    void blob(std::span<const std::uint8_t> value)
    {
        if (value.size() > max_frame_bytes)
            throw std::runtime_error("Payload too large");
        number(value.size(), 4);
        bytes.insert(bytes.end(), value.begin(), value.end());
    }
    void value(const DataValue& item, unsigned depth)
    {
        if (depth > 32)
            throw std::runtime_error("Error data nesting exceeds limit");
        const auto& data = item.value;
        if (std::holds_alternative<std::nullptr_t>(data))
            number(0, 1);
        else if (auto text_value = std::get_if<std::string>(&data))
        {
            number(1, 1);
            text(*text_value);
        }
        else if (auto integer = std::get_if<std::int64_t>(&data))
        {
            number(2, 1);
            number(static_cast<std::uint64_t>(*integer), 8);
        }
        else if (auto boolean = std::get_if<bool>(&data))
        {
            number(3, 1);
            number(*boolean ? 1 : 0, 1);
        }
        else if (auto decimal = std::get_if<double>(&data))
        {
            number(4, 1);
            number(std::bit_cast<std::uint64_t>(*decimal), 8);
        }
        else if (auto binary = std::get_if<Bytes>(&data))
        {
            number(5, 1);
            blob(*binary);
        }
        else if (auto array = std::get_if<DataValue::Array>(&data))
        {
            if (array->size() > 4096)
                throw std::runtime_error("Error array exceeds limit");
            number(6, 1);
            number(array->size(), 4);
            for (const auto& element : *array)
                value(element, depth + 1);
        }
        else if (auto object = std::get_if<DataValue::Object>(&data))
        {
            if (object->size() > 4096)
                throw std::runtime_error("Error object exceeds limit");
            number(7, 1);
            number(object->size(), 4);
            for (const auto& [key, field] : *object)
            {
                text(key);
                value(field, depth + 1);
            }
        }
    }
    void error(const Error& value, unsigned depth)
    {
        if (depth > 16)
            throw std::runtime_error("Error cause nesting exceeds limit");
        text(value.source);
        text(value.operation);
        text(value.type);
        text(value.message);
        if (value.data.size() > 4096 || value.causes.size() > 4096)
            throw std::runtime_error("Too many error diagnostics or causes");
        number(value.data.size(), 4);
        for (const auto& diagnostic : value.data)
            this->value(diagnostic, 0);
        number(value.causes.size(), 4);
        for (const auto& cause : value.causes)
            error(cause, depth + 1);
    }
};
struct Reader
{
    std::span<const std::uint8_t> bytes;
    std::size_t offset = 0;
    std::uint64_t number(unsigned count)
    {
        if (bytes.size() - offset < count)
            throw std::runtime_error("Truncated binary frame");
        std::uint64_t value = 0;
        for (unsigned i = 0; i < count; ++i)
            value |= static_cast<std::uint64_t>(bytes[offset++]) << (i * 8);
        return value;
    }
    std::span<const std::uint8_t> chunk()
    {
        const auto length = number(4);
        if (length > bytes.size() - offset)
            throw std::runtime_error("Truncated binary field");
        const auto result = bytes.subspan(offset, static_cast<std::size_t>(length));
        offset += static_cast<std::size_t>(length);
        return result;
    }
    std::string text()
    {
        auto data = chunk();
        if (data.empty())
            return {};
        return {reinterpret_cast<const char*>(data.data()), data.size()};
    }
    Bytes blob()
    {
        auto data = chunk();
        return {data.begin(), data.end()};
    }
    DataValue value(unsigned depth)
    {
        if (depth > 32)
            throw std::runtime_error("Error data nesting exceeds limit");
        const auto tag = number(1);
        switch (tag)
        {
        case 0:
            return nullptr;
        case 1:
            return text();
        case 2:
            return static_cast<std::int64_t>(number(8));
        case 3:
        {
            const auto boolean = number(1);
            if (boolean > 1)
                throw std::runtime_error("Invalid error boolean");
            return boolean == 1;
        }
        case 4:
            return std::bit_cast<double>(number(8));
        case 5:
            return blob();
        case 6:
        {
            const auto count = number(4);
            if (count > 4096)
                throw std::runtime_error("Error array exceeds limit");
            DataValue::Array array;
            for (std::uint64_t i = 0; i < count; ++i)
                array.push_back(value(depth + 1));
            return array;
        }
        case 7:
        {
            const auto count = number(4);
            if (count > 4096)
                throw std::runtime_error("Error object exceeds limit");
            DataValue::Object object;
            for (std::uint64_t i = 0; i < count; ++i)
            {
                auto key = text();
                object.emplace(std::move(key), value(depth + 1));
            }
            return object;
        }
        default:
            throw std::runtime_error("Unknown error data type");
        }
    }
    Error error(unsigned depth)
    {
        if (depth > 16)
            throw std::runtime_error("Error cause nesting exceeds limit");
        Error value{text(), text(), text(), text(), {}, {}};
        const auto data_count = number(4);
        if (data_count > 4096)
            throw std::runtime_error("Too many error diagnostics");
        for (std::uint64_t i = 0; i < data_count; ++i)
            value.data.push_back(this->value(0));
        const auto cause_count = number(4);
        if (cause_count > 4096)
            throw std::runtime_error("Too many error causes");
        for (std::uint64_t i = 0; i < cause_count; ++i)
            value.causes.push_back(error(depth + 1));
        return value;
    }
};
} // namespace

Result<Bytes> encode_frame(const Frame& frame)
{
    try
    {
        Writer w;
        w.number(1, 1);
        w.number(static_cast<std::uint8_t>(frame.kind), 1);
        w.number(static_cast<std::uint8_t>(frame.operation), 1);
        w.number(frame.ok ? 1 : 0, 1);
        w.number(frame.request_id, 8);
        w.text(frame.address);
        w.text(frame.handle);
        w.text(frame.reply_address);
        w.text(frame.message_id);
        w.text(frame.status);
        w.number(static_cast<std::uint64_t>(frame.timeout_ms), 8);
        w.number(frame.workers, 4);
        w.blob(frame.payload);
        w.number(frame.error ? 1 : 0, 1);
        if (frame.error)
            w.error(*frame.error, 0);
        if (w.bytes.size() > max_frame_bytes)
            return Result<Bytes>::failure(
                codec_error("encode_frame", "invalid_argument", "Binary frame exceeds 16 MiB"));
        return Result<Bytes>::success(std::move(w.bytes));
    }
    catch (const std::exception& e)
    {
        return Result<Bytes>::failure(codec_error("encode_frame", "protocol_error", e.what()));
    }
}
Result<Frame> decode_frame(std::span<const std::uint8_t> bytes)
{
    try
    {
        if (bytes.size() > max_frame_bytes)
            return Result<Frame>::failure(
                codec_error("decode_frame", "protocol_error", "Binary frame exceeds 16 MiB"));
        Reader r{bytes};
        if (r.number(1) != 1)
            throw std::runtime_error("Unsupported wire version");
        Frame result;
        const auto kind = r.number(1), op = r.number(1);
        if (kind < 1 || kind > 5 || op > 6)
            throw std::runtime_error("Unknown frame kind or operation");
        result.kind = static_cast<FrameKind>(kind);
        result.operation = static_cast<Operation>(op);
        const auto ok = r.number(1);
        if (ok > 1)
            throw std::runtime_error("Invalid result flag");
        result.ok = ok == 1;
        result.request_id = r.number(8);
        result.address = r.text();
        result.handle = r.text();
        result.reply_address = r.text();
        result.message_id = r.text();
        result.status = r.text();
        result.timeout_ms = static_cast<std::int64_t>(r.number(8));
        result.workers = static_cast<std::uint32_t>(r.number(4));
        result.payload = r.blob();
        const auto error_present = r.number(1);
        if (error_present > 1)
            throw std::runtime_error("Invalid error flag");
        if (error_present)
            result.error = r.error(0);
        if (r.offset != bytes.size())
            throw std::runtime_error("Trailing bytes in binary frame");
        return Result<Frame>::success(std::move(result));
    }
    catch (const std::exception& e)
    {
        return Result<Frame>::failure(codec_error("decode_frame", "protocol_error", e.what()));
    }
}
} // namespace message_hub::detail
