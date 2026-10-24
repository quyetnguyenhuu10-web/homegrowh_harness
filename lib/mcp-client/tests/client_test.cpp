#include <mcp_client>

#include <iostream>
#include <stdexcept>
#include <string>

using nlohmann::json;

namespace
{
    void check(bool value, const char* message)
    {
        if (!value) throw std::runtime_error(message);
    }
    void failure(const mcp_client::Error& error)
    {
        std::cerr << error.source << "/" << error.operation << ": " << error.message << '\n';
        for (const auto& cause : error.causes) failure(cause);
    }
    template <typename T>
    T unwrap(mcp_client::Result<T> result)
    {
        if (!result)
        {
            failure(*result.error);
            throw std::runtime_error("MCP operation failed");
        }
        return std::move(*result.value);
    }
    void unwrap(mcp_client::Result<void> result)
    {
        if (!result)
        {
            failure(*result.error);
            throw std::runtime_error("MCP operation failed");
        }
    }
    json request(const json& id, const std::string& method, json params = json::object())
    {
        return {{"jsonrpc", "2.0"}, {"id", id}, {"method", method}, {"params", std::move(params)}};
    }
}
int main(int argc, char** argv)
{
    try
    {
        check(argc == 6,
            "Expected stdio fixture, HTTP endpoint, .cmd fixture, TOML config and invalid TOML");
        const mcp_client::Error original{
            "mcp_client", "send", "dependency_error", "Request failed",
            {{{"server_id", "demo"}}},
            {{"mcp_client.stdio", "CreateProcessW", "system_error", "Spawn failed",
                {{{"api", "CreateProcessW"}, {"category", "win32"}, {"code", 2},
                    {"path", "D:/absent/server.exe"}}},
                {{"win32", "lookup", "system_error", "Executable not found",
                    {{{"code", 2}, {"category", "win32"}}}, {}}}}}
        };
        const json encoded = original;
        check(encoded.size() == 6 && encoded.at("data").is_array()
            && encoded.at("causes").is_array(), "HHError must have exactly six fields");
        const auto decoded = encoded.get<mcp_client::Error>();
        check(json(decoded) == encoded && decoded.causes.at(0).causes.at(0).data.at(0).at("code") == 2,
            "Error JSON round-trip must preserve all nested causes and native data");
        auto corrupted = encoded;
        corrupted["causes"][0]["data"] = json::object();
        bool invalid_schema_rejected = false;
        try { (void)corrupted.get<mcp_client::Error>(); }
        catch (const json::exception&) { invalid_schema_rejected = true; }
        check(invalid_schema_rejected, "Error decoder must reject a non-array data field");
        corrupted = encoded;
        corrupted["unexpected"] = true;
        invalid_schema_rejected = false;
        try { (void)corrupted.get<mcp_client::Error>(); }
        catch (const json::exception&) { invalid_schema_rejected = true; }
        check(invalid_schema_rejected, "Error decoder must not discard unknown fields");
        const auto ok_void = mcp_client::Result<void>::success();
        const auto fail_void = mcp_client::Result<void>::failure(original);
        check(ok_void && ok_void.value.has_value() && !ok_void.error.has_value()
            && !fail_void && !fail_void.value.has_value() && fail_void.error.has_value(),
            "Result<void> must expose exactly one authoritative value/error branch");
        const auto invalid = mcp_client::parse_server_config(
            "invalid", {{"type", "stdio"}, {"command", ""}});
        check(!invalid && invalid.error->type == "validation_error",
            "Invalid stdio config must fail");
        const auto explicit_sse = mcp_client::parse_server_config(
            "invalid", {{"type", "sse"}, {"url", argv[2]}});
        check(!explicit_sse,
            "Legacy SSE requires explicit protocol_version 2024-11-05 (no implicit downgrade)");
        const auto legacy_config = unwrap(mcp_client::parse_server_config(
            "legacy", {{"type", "sse"}, {"url", std::string(argv[2]).substr(0,
                std::string(argv[2]).rfind("/mcp")) + "/legacy/sse"},
                {"protocol_version", "2024-11-05"}, {"timeout_ms", 3000}}));
        check(legacy_config.transport == mcp_client::Transport::legacy_sse,
            "Legacy SSE is a separate explicit transport");
        auto unsafe_sse = legacy_config;
        unsafe_sse.url = std::string(argv[2]).substr(0,
            std::string(argv[2]).rfind("/mcp")) + "/legacy/cross-origin";
        mcp_client::Connection rejected_endpoint;
        const auto rejected_open = rejected_endpoint.connect(unsafe_sse);
        check(!rejected_open && rejected_open.error->causes.size() == 1,
            "Legacy SSE must reject a server-announced cross-origin POST endpoint");
        check(!mcp_client::parse_server_config("ambiguous",
            {{"type", "http"}, {"command", "tool"}, {"url", argv[2]}}),
            "Conflicting stdio/HTTP configuration must fail");
        const auto configs = unwrap(mcp_client::load_server_configs(argv[4]));
        check(configs.size() == 3
            && configs.at("local").command == argv[1]
            && configs.at("local").args.size() == 1
            && configs.at("local").args.at(0) == "argument with spaces"
            && configs.at("remote").url == argv[2]
            && configs.at("modern").protocol_version == "2026-07-28",
            "TOML configuration must preserve server identities and connection settings");
        check(configs.at("local").env.at("MCP_SMOKE") == "loaded-from-toml",
            "TOML nested environment variables");
        auto bad_toml = mcp_client::load_server_configs(argv[5]);
        check(!bad_toml && bad_toml.error->causes.size() == 1
            && bad_toml.error->causes[0].type == "toml_parse_error"
            && bad_toml.error->causes[0].data.at(0).contains("line"),
            "TOML syntax errors must retain parser line and nested Error cause");
        mcp_client::Connection absent_server;
        const auto absent = absent_server.connect_from_toml(argv[4], "absent");
        check(!absent && absent.error->type == "validation_error"
            && !absent_server.connected(), "Unknown TOML server must fail without spawning");
#ifdef _WIN32
        auto missing = unwrap(mcp_client::parse_server_config(
            "missing", {{"type", "stdio"}, {"command", "C:/invalid/mcp/no-such-executable.exe"}}));
        mcp_client::Connection missing_server;
        auto spawned = missing_server.connect(missing);
        check(!spawned && spawned.error->causes.size() == 1
            && spawned.error->causes[0].operation == "CreateProcessW",
            "Missing executable preserves native CreateProcessW failure");
        const auto& native = spawned.error->causes[0];
        check(native.data.at(0).at("api") == "CreateProcessW"
            && native.data.at(0).at("category") == "win32"
            && native.data.at(0).at("code").is_number_integer()
            && native.data.at(0).at("command") == "C:/invalid/mcp/no-such-executable.exe",
            "Native process failure must retain API, category, OS code and command");
        check(json(spawned.error.value()).at("causes").at(0).at("data").at(0).at("code")
            == native.data.at(0).at("code"), "Cross-boundary serialization must preserve original error");
#endif

        auto local = unwrap(mcp_client::parse_server_config(
            "local", {{"type", "stdio"}, {"command", argv[1]},
                {"args", {"argument with spaces"}}, {"timeout_ms", 2000}}));
        mcp_client::Connection child;
        unwrap(child.connect(local));
        check(child.connected() && child.server_id() == "local", "Local ownership");
        check(!child.connect(local), "Double connect must fail");
        unwrap(child.send(request("req-1", "tools/list")));
        check(!child.send(request("req-1", "tools/list")), "Duplicate outstanding request ID");
        const auto notification = unwrap(child.receive());
        check(notification["method"] == "notifications/message", "Must receive server notifications");
        const auto response = unwrap(child.receive());
        check(response["id"] == "req-1" && response["result"]["argv"] == "argument with spaces",
            "stdio read/write JSON-RPC correlation and argv quoting");
        unwrap(child.send(request(20, "tools/call", {{"name", "echo"}})));
        check(unwrap(child.receive())["id"] == 20, "Numeric request IDs are preserved");
        unwrap(child.disconnect());
        check(!child.connected() && !child.send(request(1, "tools/list")),
            "Closed stdio channel cannot send");

        mcp_client::Connection from_toml;
        unwrap(from_toml.connect_from_toml(argv[4], "local"));
        check(from_toml.connected() && !from_toml.initialized(), "TOML opens only selected server");
        const auto initialized = unwrap(from_toml.initialize(
            "init", "homegrowh-test", "1.0"));
        check(from_toml.initialized()
            && initialized["protocolVersion"] == "2025-11-25"
            && initialized["serverInfo"]["name"] == "fixture",
            "TOML server must initialize using negotiated MCP protocol");
        check(!from_toml.initialize("repeat", "homegrowh-test", "1.0"),
            "Double initialization is invalid");
        unwrap(from_toml.send(request("from-toml", "tools/list")));
        check(unwrap(from_toml.receive())["method"] == "notifications/message",
            "Notification before tools/list result remains visible to caller");
        check(unwrap(from_toml.receive())["id"] == "from-toml",
            "Initialized TOML connection can issue normal MCP requests");
        unwrap(from_toml.disconnect());

#ifdef _WIN32
        local.command = argv[3];
        local.args = {argv[1], "cmd argument with spaces"};
        mcp_client::Connection script;
        unwrap(script.connect(local));
        unwrap(script.send(request("cmd", "tools/call")));
        check(unwrap(script.receive())["result"]["argv"] == "cmd argument with spaces",
            "Windows .cmd MCP server launcher preserves argv");
        unwrap(script.disconnect());
#endif

        auto remote = unwrap(mcp_client::parse_server_config(
            "remote", {{"type", "http"}, {"url", argv[2]}, {"timeout_ms", 2000}}));
        auto tunnel_config = unwrap(mcp_client::parse_server_config("tunnel-check",
            {{"type", "http"}, {"tunnel_id", "Vendor-42"},
             {"tunnel_url_template", "https://mcp.example.test/route/{tunnel_id}"}}));
        mcp_client::Connection tunnel_local;
        unwrap(tunnel_local.connect(tunnel_config)); // no unsolicited network call
        unwrap(tunnel_local.disconnect());
        tunnel_config.url = "https://another.example.test/mcp";
        check(!tunnel_local.connect(tunnel_config),
            "A directly constructed tunnel config cannot spoof an unrelated destination");
        mcp_client::Connection http;
        unwrap(http.connect(remote));
        mcp_client::Connection remote_from_toml;
        unwrap(remote_from_toml.connect_from_toml(argv[4], "remote"));
        check(remote_from_toml.connected() && !remote_from_toml.initialized(),
            "HTTP TOML connection opens without making an unsolicited request");
        unwrap(remote_from_toml.disconnect());
        auto bad_version = remote;
        bad_version.protocol_version = "untrusted";
        mcp_client::Connection invalid_protocol;
        check(!invalid_protocol.connect(bad_version),
            "Direct config may not bypass protocol-version validation");
        auto poisoned = remote;
        poisoned.protocol_version = "2026-07-28";
        mcp_client::Connection protected_headers;
        unwrap(protected_headers.connect(poisoned));
        const auto header_attack = protected_headers.send(request(
            "header-attack", "tools/call", {{"name", "echo\r\nMcp-Method: injected"}}));
        check(!header_attack && header_attack.error->causes.size() == 1
            && header_attack.error->causes[0].type == "validation_error",
            "Reject HTTP header injection in tool names");
        unwrap(protected_headers.disconnect());
        unwrap(http.send(request(1, "initialize")));
        const auto initialization = unwrap(http.receive());
        check(initialization["id"] == 1, "HTTP JSON response");
        unwrap(http.send(request("sse", "tools/list")));
        const auto progress = unwrap(http.receive());
        check(progress["method"] == "notifications/progress", "SSE notification decoded");
        check(unwrap(http.receive())["id"] == "sse", "SSE result correlation");
        unwrap(http.send({{"jsonrpc", "2.0"}, {"method", "notifications/initialized"}}));
        check(!http.receive(), "HTTP 202 notification has no response message");
        unwrap(http.disconnect());

        remote.protocol_version = "2026-07-28";
        mcp_client::Connection modern;
        unwrap(modern.connect(remote));
        check(!modern.initialize("wrong-era", "homegrowh-test", "1.0"),
            "Legacy handshake must not silently run for a modern protocol");
        const auto discovered = unwrap(modern.discover("discover", "homegrowh-test", "1.0"));
        check(modern.initialized() && discovered["supportedVersions"][0] == "2026-07-28"
            && discovered["_meta"]["io.modelcontextprotocol/serverInfo"]["name"] == "http-fixture",
            "Modern MCP discovery retains capabilities and server information");
        unwrap(modern.send(request("modern", "tools/call", {{"name", "echo"}, {"arguments", json::object()},
            {"_meta", {{"io.modelcontextprotocol/clientInfo", {{"name", "test"}, {"version", "1"}}}}}})));
        check(unwrap(modern.receive())["id"] == "modern", "2026 request headers");
        std::uint32_t answered = 0;
        auto input_handler = [&](const std::string& key, const json& input)
            -> mcp_client::Result<json> {
            check(key == "confirm" && input.at("method") == "elicitation/create",
                "MRTR caller must receive exact server input request");
            ++answered;
            return mcp_client::Result<json>::success({
                {"action", "accept"}, {"content", {{"ok", true}}}});
        };
        const auto fresh_id = [](const json&, std::uint32_t round) -> json {
            return "mrtr-" + std::to_string(round);
        };
        const auto mrtr = unwrap(modern.request_with_mrtr(
            request("mrtr-start", "tools/call", {{"name", "mrtr_demo"},
                {"arguments", json::object()}}), input_handler, fresh_id));
        check(mrtr["id"] == "mrtr-2" && mrtr["result"]["resultType"] == "complete"
            && answered == 1, "MRTR must handle keyed inputs and requestState-only retries");
        const auto loop = modern.request_with_mrtr(
            request("loop-start", "tools/call", {{"name", "mrtr_loop"}}),
            input_handler, fresh_id, 2);
        check(!loop && loop.error->type == "resource_limit",
            "MRTR must cap retries of requestState-only results");
        const auto unknown = modern.request_with_mrtr(
            request("invalid-start", "tools/call", {{"name", "mrtr_invalid"}}),
            input_handler, fresh_id);
        check(!unknown && unknown.error->type == "unsupported_operation",
            "MRTR must not call untrusted input methods");
        const auto server_error = unwrap(modern.request_with_mrtr(
            request("error-start", "tools/call", {{"name", "mrtr_error"}}),
            input_handler, fresh_id));
        check(server_error.contains("error") && server_error["error"]["code"] == -32602,
            "MRTR must preserve JSON-RPC server errors");
        const auto old_era = http.request_with_mrtr(
            request("old-era", "tools/call", {{"name", "mrtr_demo"}}),
            input_handler, fresh_id);
        check(!old_era && old_era.error->type == "state_error",
            "MRTR cannot run on disconnected clients");
        unwrap(modern.disconnect());
        mcp_client::Connection legacy;
        unwrap(legacy.connect(legacy_config));
        const auto legacy_init = unwrap(legacy.initialize(
            "legacy-init", "homegrowh-test", "1"));
        check(legacy_init["protocolVersion"] == "2024-11-05",
            "Legacy SSE initializes over the long-lived GET and POST endpoint");
        unwrap(legacy.send(request("legacy-list", "tools/list")));
        check(unwrap(legacy.receive())["method"] == "notifications/message",
            "Legacy SSE delivers asynchronous notifications on subscription GET");
        check(unwrap(legacy.receive())["id"] == "legacy-list",
            "Legacy SSE correlates posted request results");
        unwrap(legacy.disconnect());
        mcp_client::Connection listening;
        const auto listening_config = unwrap(mcp_client::parse_server_config(
            "listening", {{"type", "http"}, {"url", argv[2]},
                {"protocol_version", "2025-11-25"}, {"timeout_ms", 3000}}));
        unwrap(listening.connect(listening_config));
        check(!listening.subscribe_http_notifications(),
            "A 2025 GET subscription must wait until initialization");
        unwrap(listening.initialize("listen-init", "homegrowh-test", "1"));
        unwrap(listening.subscribe_http_notifications());
        check(!listening.subscribe_http_notifications(), "Duplicate standalone GET listener rejected");
        unwrap(listening.send({{"jsonrpc", "2.0"}, {"method", "notifications/push"}}));
        const auto changed = unwrap(listening.receive());
        check(changed["method"] == "notifications/tools/list_changed"
            && changed["params"]["stream"] == "2025-GET",
            "2025 MCP GET subscription must deliver unsolicited SSE notifications");
        unwrap(listening.unsubscribe_http_notifications());
        unwrap(listening.disconnect());
        auto no_get_config = listening_config;
        no_get_config.url = std::string(argv[2]) + "/no-get";
        mcp_client::Connection no_get;
        unwrap(no_get.connect(no_get_config));
        unwrap(no_get.initialize("noget-init", "homegrowh-test", "1"));
        const auto unsupported_get = no_get.subscribe_http_notifications();
        check(!unsupported_get,
            "2025 standalone SSE subscription must report an unsupported GET");
        unwrap(no_get.disconnect());
        mcp_client::Connection modern_get;
        unwrap(modern_get.connect(remote));
        check(!modern_get.subscribe_http_notifications(),
            "Modern 2026 GET subscription is prohibited");
        unwrap(modern_get.disconnect());
        mcp_client::Connection failed;
        unwrap(failed.connect(remote));
        const auto mismatch = failed.send(request("expected", "bad/id"));
        check(bool(mismatch), "Transport should not conflate protocol mismatch with HTTP failure");
        auto unmatched = failed.receive();
        check(!unmatched && unmatched.error->type == "protocol_error", "Reject wrong response ID");
        unwrap(failed.disconnect());
        mcp_client::Connection rejected;
        unwrap(rejected.connect(remote));
        const auto unauthorized = rejected.send(request(2, "bad/auth"));
        check(!unauthorized && unauthorized.error->causes.size() == 1
            && unauthorized.error->causes[0].type == "http_error",
            "HTTP native error remains a full nested HHError cause");
        const auto& http_cause = unauthorized.error->causes.at(0);
        check(http_cause.data.at(0).at("status_code") == 401
            && http_cause.data.at(0).at("status_line").get<std::string>().find("401")
                != std::string::npos
            && http_cause.data.at(0).at("body").get<std::string>().find("invalid_token")
                != std::string::npos
            && json(*unauthorized.error).at("causes").at(0).at("data").at(0).at("body")
                == http_cause.data.at(0).at("body"),
            "HTTP errors must retain raw response body, status line and complete nested cause");
        unwrap(rejected.disconnect());
        std::cout << "mcp client integration PASS\n";
        return 0;
    }
    catch (const std::exception& ex)
    {
        std::cerr << ex.what() << '\n';
        return 1;
    }
}
