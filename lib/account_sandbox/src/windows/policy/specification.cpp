#include "specification.h"
#include "error/error.shared_leaf.h"
#include <array>
#include <initializer_list>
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

        void append_string(std::vector<std::byte>& bytes, std::size_t field, std::string_view value)
        {
            align(bytes);
            const auto at = bytes.size();
            bytes.resize(at + 4 + value.size() + 1);
            put(bytes, at, static_cast<std::uint32_t>(value.size()), 4);
            for (std::size_t i = 0; i < value.size(); ++i)
                bytes[at + 4 + i] = std::byte(value[i]);
            put(bytes, field, static_cast<std::uint32_t>(at - field), 4);
        }

        void append_loopback_subnet(std::vector<std::byte>& bytes, std::size_t field,
            std::string_view address, std::uint8_t prefix)
        {
            // IpSubnet: address(0):string, prefix_length(1):ubyte.
            align(bytes);
            const auto vt = bytes.size();
            bytes.resize(vt + 8 + 12);
            const auto object = vt + 8;
            put(bytes, vt, 8, 2); put(bytes, vt + 2, 12, 2);
            put(bytes, vt + 4, 4, 2); put(bytes, vt + 6, 8, 2);
            put(bytes, object, 8, 4);
            bytes[object + 8] = std::byte(prefix);
            put(bytes, field, static_cast<std::uint32_t>(object - field), 4);
            append_string(bytes, object + 4, address);
        }

        struct ip_range { std::string_view address; std::uint8_t prefix; };
        void append_loopback_destination(std::vector<std::byte>& bytes, std::size_t field,
            ip_range range, bool except_host_loopback)
        {
            // DestinationRule: subnet(0):IpSubnet, except(1):[IpSubnet].
            align(bytes);
            const auto vt = bytes.size();
            bytes.resize(vt + 8 + (except_host_loopback ? 12 : 8));
            const auto object = vt + 8;
            put(bytes, vt, except_host_loopback ? 8 : 6, 2);
            put(bytes, vt + 2, except_host_loopback ? 12 : 8, 2);
            put(bytes, vt + 4, 4, 2);
            if (except_host_loopback) put(bytes, vt + 6, 8, 2);
            put(bytes, object, 8, 4);
            put(bytes, field, static_cast<std::uint32_t>(object - field), 4);
            append_loopback_subnet(bytes, object + 4, range.address, range.prefix);
            if (except_host_loopback)
            {
                // Exclude the sole authorized IPv4 localhost address from
                // the 127/8 deny; alternate 127/8 host addresses stay denied.
                align(bytes);
                const auto except = bytes.size();
                bytes.resize(except + 8);
                put(bytes, except, 1, 4);
                put(bytes, object + 8, static_cast<std::uint32_t>(except - object - 8), 4);
                append_loopback_subnet(bytes, except + 4, "127.0.0.1", 32);
            }
        }

        void append_endpoint_destinations(std::vector<std::byte>& bytes, std::size_t field,
            std::initializer_list<ip_range> ranges, bool deny_private)
        {
            // One EndpointRule with explicit destination subnets. No port list
            // means all destination ports/protocols, including TCP and UDP.
            align(bytes);
            const auto rules = bytes.size();
            bytes.resize(rules + 8);
            put(bytes, rules, 1, 4);
            put(bytes, field, static_cast<std::uint32_t>(rules - field), 4);

            align(bytes);
            const auto vt = bytes.size();
            bytes.resize(vt + 8 + 8);
            const auto object = vt + 8;
            put(bytes, vt, 6, 2); put(bytes, vt + 2, 8, 2); put(bytes, vt + 4, 4, 2);
            put(bytes, object, 8, 4);
            put(bytes, rules + 4, static_cast<std::uint32_t>(object - rules - 4), 4);

            align(bytes);
            const auto destinations = bytes.size();
            bytes.resize(destinations + 4 + ranges.size() * 4);
            put(bytes, destinations, static_cast<std::uint32_t>(ranges.size()), 4);
            put(bytes, object + 4, static_cast<std::uint32_t>(destinations - object - 4), 4);
            std::size_t i = 0;
            for (const auto& range : ranges)
            {
                append_loopback_destination(bytes, destinations + 4 + i * 4, range,
                    deny_private && range.address == "127.0.0.0");
                ++i;
            }
        }

        void append_network_policy(std::vector<std::byte>& bytes, std::size_t root_field,
            network_access access, bool host_loopback)
        {
            // NetworkPolicy fields: proxy(0), egress(1), peer(2), ingress(3).
            // PSEC's MXC-Loopback peer and networkLoopback capability authorize
            // host sockets; egress still limits endpoints when internet is denied.
            align(bytes);
            const auto network_vtable = bytes.size();
            bytes.resize(network_vtable + 12 + (host_loopback ? 12 : 8));
            const auto network_object = network_vtable + 12;
            put(bytes, network_vtable, 12, 2);       // vtable byte length
            put(bytes, network_vtable + 2, host_loopback ? 12 : 8, 2);
            put(bytes, network_vtable + 6, 4, 2);    // egress field offset
            if (host_loopback) put(bytes, network_vtable + 8, 8, 2);
            put(bytes, network_object, 12, 4);       // signed vtable offset
            put(bytes, root_field, static_cast<std::uint32_t>(network_object - root_field), 4);

            // EndpointPolicy fields: default_action(0), allow(1), deny(2).
            // FilterAction: deny = 0, allow = 1.
            align(bytes);
            const auto egress_vtable = bytes.size();
            const bool block_private = host_loopback && access == network_access::internet_client;
            bytes.resize(egress_vtable + 12 + (block_private ? 16 : host_loopback ? 12 : 8));
            const auto egress_object = egress_vtable + 12;
            put(bytes, egress_vtable, block_private ? 10 : host_loopback ? 8 : 10, 2);
            put(bytes, egress_vtable + 2, block_private ? 16 : host_loopback ? 12 : 8, 2);
            put(bytes, egress_vtable + 4, 4, 2);
            if (host_loopback) put(bytes, egress_vtable + 6, 8, 2);
            if (block_private) put(bytes, egress_vtable + 8, 12, 2);
            put(bytes, egress_object, 12, 4);
            bytes[egress_object + 4] = access == network_access::internet_client
                ? std::byte{1} : std::byte{0};
            const auto network_egress_field = network_object + 4;
            put(bytes, network_egress_field,
                static_cast<std::uint32_t>(egress_object - network_egress_field), 4);
            if (host_loopback)
            {
                append_endpoint_destinations(bytes, egress_object + 8,
                    {{"127.0.0.1", 32}, {"::1", 128}}, false);
                if (block_private)
                {
                    // internetClient already permits public internet. Granting
                    // privateNetworkClientServer for local loopback must not
                    // silently expose RFC1918/LAN, local-link, CGNAT or other
                    // non-public destinations when the Internet toggle is ON.
                    append_endpoint_destinations(bytes, egress_object + 12,
                        {{"0.0.0.0", 8}, {"10.0.0.0", 8}, {"100.64.0.0", 10},
                         {"127.0.0.0", 8}, {"169.254.0.0", 16}, {"172.16.0.0", 12},
                         {"192.168.0.0", 16}, {"198.18.0.0", 15}, {"224.0.0.0", 4},
                         {"240.0.0.0", 4}, {"::", 128}, {"fc00::", 7},
                         {"fe80::", 10}, {"ff00::", 8}}, true);
                }
                append_string(bytes, network_object + 8, "MXC-Loopback");
            }
        }
        void append_network_capabilities(std::vector<std::byte>& bytes, std::size_t root_field,
            network_access network, bool host_loopback)
        {
            std::string capabilities;
            if (network == network_access::internet_client) capabilities = "internetClient";
            if (host_loopback)
            {
                if (!capabilities.empty()) capabilities += ',';
                capabilities += "privateNetworkClientServer,networkLoopback";
            }
            if (!capabilities.empty()) append_string(bytes, root_field, capabilities);
        }
    }
    std::vector<std::byte> filesystem_specification(const std::filesystem::path& workspace,
        const std::vector<std::filesystem::path>& read_only, network_access network,
        const std::vector<std::filesystem::path>& additional_writes,
        bool workspace_read_only, bool host_loopback)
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
        put(bytes, 12, 4, 2);
        put(bytes, 22, (read_only.empty() && !workspace_read_only) ? 0 : 12, 2);
        put(bytes, 26, 16, 2);
        if (network == network_access::internet_client || host_loopback)
            put(bytes, 14, 20, 2);
        put(bytes, 32, 24, 4); put(bytes, 36, 1, 2);
        std::vector<std::filesystem::path> writable;
        if (!workspace_read_only) writable.push_back(workspace);
        writable.insert(writable.end(), additional_writes.begin(), additional_writes.end());
        // An absent fs_read_write field is distinct from a present null
        // vector. Both would permit writes nowhere, but PSEC rejects the
        // latter encoding rather than treating it as a valid empty grant.
        put(bytes, 20, writable.empty() ? 0 : 8, 2);
        path_vector(bytes, 40, writable);
        auto readable = read_only;
        if (workspace_read_only) readable.push_back(workspace);
        path_vector(bytes, 44, readable);
        append_network_policy(bytes, 48, network, host_loopback);
        append_network_capabilities(bytes, 52, network, host_loopback);
        return bytes;
    }
}
