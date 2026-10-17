#include <tool/tool_worker.h>
#include <tool/tool_worker.packet.h>
#include <error/error.shared_leaf.h>
#include <iostream>
int main()
{
    try
    {
        // A single JSONL packet may cross transport chunk boundaries. The
        // worker must not deliver it until the complete newline-terminated
        // frame is available, and must verify the approved call identity.
        const nlohmann::json call = {{"id", "call-3"}, {"function", {{"name", "read"}}}};
        const nlohmann::json packet = {
            {"command_id", 3},
            {"tool_call", call},
            {"result", {{"tool_call_id", "call-3"}}}
        };
        std::string partial;
        std::deque<nlohmann::json> frames;
        const std::string wire = packet.dump() + "\n";
        const auto middle = wire.size() / 2;
        sessions_v2::detail::append_tool_worker_packets(partial, frames,
            std::string_view(wire.data(), middle));
        if (!frames.empty() || partial.size() != middle) return 1;
        sessions_v2::detail::append_tool_worker_packets(partial, frames,
            std::string_view(wire.data() + middle, wire.size() - middle));
        if (frames.size() != 1 || !partial.empty() || frames.front() != packet) return 1;
        sessions_v2::detail::validate_tool_worker_packet(frames.front(), 3, call);
        bool mismatched = false;
        try { sessions_v2::detail::validate_tool_worker_packet(frames.front(), 4, call); }
        catch (const sessions_v2::ErrorException& error)
        {
            mismatched = error.error().source == "sessions_v2"
                && error.error().operation == "tool_worker"
                && error.error().type == "protocol_error"
                && error.error().data.at(0).at("command_id") == 4;
        }
        if (!mismatched) return 1;

        account_sandbox::native_request request; // Invalid request must fail before any launch or OS mutation.
        sessions_v2::detail::ToolWorker worker(std::move(request));
        try { (void)worker.execute({{"id", "fixture"}}, 5000); }
        catch (const sessions_v2::ErrorException& error)
        {
            const auto& original = error.error();
            const auto json = nlohmann::json(original);
            if (original.source != "account_sandbox" || !json["data"].is_array()
                || !json["causes"].is_array()) return 1;
            std::cout << "ToolWorker preserves account_sandbox error without restarting PASS\n";
            return 0;
        }
        return 1;
    }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
