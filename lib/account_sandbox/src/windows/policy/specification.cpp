#include "specification.h"
#include "error/error.shared_leaf.h"
#include <limits>
#include <string>

namespace account_sandbox::detail
{
    namespace
    {
        // PSEC 1.0 FlatBuffers wire layout from Microsoft's published
        // ProcessSecurityEnvironment.fbs. This intentionally encodes an
        // explicit network policy rather than relying on unspecified
        // behavior when the field is absent.
        // https://github.com/microsoft/mxc/blob/6cd3d58f05d3447e67109cfb75e042803b843ca4/external/windows-sdk/ProcessSecurityEnvironment.fbs
        void put(std::vector<std::byte>& bytes, std::size_t at, std::uint32_t value, std::size_t width)
        {
            for (std::size_t i = 0; i < width; ++i)
                bytes.at(at + i) = std::byte((value >> (8 * i)) & 255);
        }
        void align(std::vector<std::byte>& bytes)
        { while (bytes.size() % 4) bytes.push_back(std::byte{}); }
        void path_vector(std::vector<std::byte>& bytes, std::size_t field,
            const std::vector<std::filesystem::path>& paths)
        {
            if (paths.empty()) return;
            align(bytes);
            const auto base = bytes.size();
            bytes.resize(base + 4 + paths.size() * 4);
            put(bytes, base, static_cast<std::uint32_t>(paths.size()), 4);
            put(bytes, field, static_cast<std::uint32_t>(base - field), 4);
            for (std::size_t i = 0; i < paths.size(); ++i)
            {
                align(bytes);
                const auto value = paths[i].u8string();
                const auto offset = bytes.size();
                bytes.resize(offset + 4 + value.size() + 1);
                put(bytes, offset, static_cast<std::uint32_t>(value.size()), 4);
                for (std::size_t j = 0; j < value.size(); ++j) bytes[offset + 4 + j] = std::byte(value[j]);
                const auto cell = base + 4 + i * 4;
                put(bytes, cell, static_cast<std::uint32_t>(offset - cell), 4);
                if (bytes.size() > 16 * 1024 * 1024) invalid("Native policy exceeds 16 MiB");
            }
        }

        void append_network_policy(std::vector<std::byte>& bytes, std::size_t root_field,
            network_access access)
        {
            // NetworkPolicy fields: proxy(0), egress(1), peer(2), ingress(3).
            // The network table carries only an explicit egress policy.
            align(bytes);
            const auto network_vtable = bytes.size();
            bytes.resize(network_vtable + 12 + 8);
            const auto network_object = network_vtable + 12;
            put(bytes, network_vtable, 12, 2);       // vtable byte length
            put(bytes, network_vtable + 2, 8, 2);    // table byte length
            put(bytes, network_vtable + 6, 4, 2);    // egress field offset
            put(bytes, network_object, 12, 4);       // signed vtable offset
            put(bytes, root_field, static_cast<std::uint32_t>(network_object - root_field), 4);

            // EndpointPolicy fields: default_action(0), allow(1), deny(2).
            // FilterAction: deny = 0, allow = 1.
            align(bytes);
            const auto egress_vtable = bytes.size();
            bytes.resize(egress_vtable + 12 + 8);
            const auto egress_object = egress_vtable + 12;
            put(bytes, egress_vtable, 10, 2);
            put(bytes, egress_vtable + 2, 8, 2);
            put(bytes, egress_vtable + 4, 4, 2);
            put(bytes, egress_object, 12, 4);
            bytes[egress_object + 4] = access == network_access::internet_client
                ? std::byte{1} : std::byte{0};
            const auto network_egress_field = network_object + 4;
            put(bytes, network_egress_field,
                static_cast<std::uint32_t>(egress_object - network_egress_field), 4);
        }
        void append_internet_capability(std::vector<std::byte>& bytes, std::size_t root_field)
        {
            // Microsoft MXC adds internetClient for egress allow. PSEC
            // serializes capability names as a comma-separated UTF-8 string.
            constexpr std::string_view capability = "internetClient";
            align(bytes);
            const auto start = bytes.size();
            bytes.resize(start + 4 + capability.size() + 1);
            put(bytes, start, static_cast<std::uint32_t>(capability.size()), 4);
            for (std::size_t i = 0; i < capability.size(); ++i)
                bytes[start + 4 + i] = std::byte(capability[i]);
            put(bytes, root_field, static_cast<std::uint32_t>(start - root_field), 4);
        }
    }
    std::vector<std::byte> filesystem_specification(const std::filesystem::path& workspace,
        const std::vector<std::filesystem::path>& read_only, network_access network)
    {
        if (network != network_access::none && network != network_access::internet_client)
            invalid("Invalid PSEC network access (expected none or internet_client)");
        // Root at 32, vtable at 8. Present slots: version(0), optional
        // capabilities(1), fs_read_write(4), fs_read_only(5),
        // network_policy(7). No permissive learning mode.
        std::vector<std::byte> bytes(56);
        put(bytes, 0, 32, 4);
        bytes[4] = std::byte{'P'}; bytes[5] = std::byte{'S'};
        bytes[6] = std::byte{'E'}; bytes[7] = std::byte{'C'};
        put(bytes, 8, 20, 2); put(bytes, 10, 24, 2);
        put(bytes, 12, 4, 2); put(bytes, 20, 8, 2);
        put(bytes, 22, read_only.empty() ? 0 : 12, 2);
        put(bytes, 26, 16, 2);
        if (network == network_access::internet_client)
            put(bytes, 14, 20, 2);
        put(bytes, 32, 24, 4); put(bytes, 36, 1, 2);
        path_vector(bytes, 40, {workspace});
        path_vector(bytes, 44, read_only);
        append_network_policy(bytes, 48, network);
        if (network == network_access::internet_client)
            append_internet_capability(bytes, 52);
        return bytes;
    }
}
