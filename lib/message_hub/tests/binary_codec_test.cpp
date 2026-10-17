#include "../src/wire_frame.shared_leaf.h"
#include <cassert>
#include <cstdint>
#include <iostream>
#include <stdexcept>

int main() {
    using namespace message_hub;
    using namespace message_hub::detail;
    try {
        Frame frame;
        frame.kind = FrameKind::data;
        frame.operation = Operation::send;
        frame.request_id = 0x0102030405060708ULL;
        frame.address = "binary.stream";
        frame.message_id = "message-17";
        frame.payload = {0x00, 0xFF, 0xC3, 0x28, 0x80, 0x01};
        frame.ok = false;
        frame.error = Error{"message_hub", "send", "dependency_error",
                            "Transport failure", {},
                            {Error{"message_hub", "write_frame", "system_error",
                                   "WriteFile failed",
                                   {{{"api", std::string("WriteFile")},
                                     {"code", std::int64_t(5)},
                                     {"category", std::string("system")}}}, {}}}};
        const auto encoded = encode_frame(frame);
        assert(encoded.ok());
        assert((*encoded.value)[0] == 1 && (*encoded.value)[1] == 3);
        // request_id begins at binary offset 4 and is little-endian.
        assert((*encoded.value)[4] == 8 && (*encoded.value)[11] == 1);
        auto decoded = decode_frame(*encoded.value);
        assert(decoded.ok());
        assert(decoded.value->payload == frame.payload);
        assert(decoded.value->request_id == frame.request_id);
        assert(decoded.value->error->causes.size() == 1);
        const auto& original_error = decoded.value->error->causes[0].data[0];
        const auto& fields = std::get<DataValue::Object>(original_error.value);
        assert(std::get<std::int64_t>(fields.at("code").value) == 5);
        frame.error->data = {
            nullptr, true, std::int64_t(-7), 3.25, std::string("text"),
            Bytes{0x00, 0xFF},
            DataValue::Array{std::int64_t(1), nullptr, true},
            DataValue::Object{{"list", DataValue::Array{false, std::string("nested")}}}
        };
        auto advanced = decode_frame(*encode_frame(frame).value);
        assert(advanced.ok());
        assert(advanced.value->error->data.size() == 8);
        assert(std::get<Bytes>(advanced.value->error->data[5].value) == Bytes({0x00, 0xFF}));
        assert(std::get<DataValue::Array>(advanced.value->error->data[6].value).size() == 3);

        auto truncated = *encoded.value;
        truncated.pop_back();
        assert(!decode_frame(truncated).ok());
        auto trailing = *encoded.value;
        trailing.push_back(0);
        assert(!decode_frame(trailing).ok());
        auto bad_version = *encoded.value;
        bad_version[0] = 99;
        assert(!decode_frame(bad_version).ok());
        const Bytes oversize(max_frame_bytes + 1);
        assert(!decode_frame(oversize).ok());
        std::cout << "message_hub_binary_codec: PASS\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "message_hub_binary_codec: " << error.what() << '\n';
        return 1;
    }
}
