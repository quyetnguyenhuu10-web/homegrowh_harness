#include <fsystem>

#include <CLI/CLI.hpp>
#include <nlohmann/json.hpp>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>
#include <utility>

// The executable owns its complete JSON toolcall boundary in this translation unit.
// Both standalone and multicall builds compile this same conditional implementation.
#include <cstdint>
#include <string>

#include <nlohmann/json.hpp>

namespace toolcall_protocol
{
using json = nlohmann::json;

/*
 * Provider-agnostic normalized tool call:
 * {
 *   "version": 1,
 *   "tool": "read_file",
 *   "call_id": "call_...",
 *   "arguments": { "requests": [ ... ] }
 * }
 *
 * Provider-specific tool-call parsing belongs in the TypeScript router.
 * Every filesystem executable can reuse this envelope and only parse its
 * own request items.
 */
struct Invocation
{
    std::uint32_t version = 1;
    std::string tool;
    json call_id = nullptr;
    json requests = json::array();
    bool legacy_input = false;
};

inline bool append_requests(const json& source, json& requests, std::string& error)
{
    if (source.is_array())
    {
        for (const json& item : source)
        {
            if (!item.is_object())
            {
                error = "requests phải là mảng object";
                return false;
            }

            requests.push_back(item);
        }

        return true;
    }

    if (source.is_object())
    {
        requests.push_back(source);
        return true;
    }

    error = "requests phải là object hoặc mảng object";
    return false;
}

inline bool parse_invocation(const json& root, const std::string& expected_tool, Invocation& invocation,
                             std::string& error)
{
    invocation.tool = expected_tool;

    const bool envelope = root.is_object() && (root.contains("tool") || root.contains("arguments") ||
                                               root.contains("version") || root.contains("call_id"));

    if (!envelope)
    {
        invocation.legacy_input = true;
        return append_requests(root, invocation.requests, error);
    }

    if (!root.is_object())
    {
        error = "tool call envelope phải là object";
        return false;
    }

    if (root.contains("version"))
    {
        if (!root.at("version").is_number_unsigned())
        {
            error = "version phải là số nguyên không âm";
            return false;
        }

        invocation.version = root.at("version").get<std::uint32_t>();
        if (invocation.version != 1)
        {
            error = "version tool call chưa được hỗ trợ";
            return false;
        }
    }

    if (!root.contains("tool") || !root.at("tool").is_string())
    {
        error = "Thiếu trường chuỗi: tool";
        return false;
    }

    invocation.tool = root.at("tool").get<std::string>();
    if (invocation.tool != expected_tool)
    {
        error = "Sai tool: expected " + expected_tool + ", received " + invocation.tool;
        return false;
    }

    if (root.contains("call_id"))
    {
        const json& call_id = root.at("call_id");
        if (!call_id.is_null() && !call_id.is_string())
        {
            error = "call_id phải là string hoặc null";
            return false;
        }

        invocation.call_id = call_id;
    }

    if (!root.contains("arguments"))
    {
        error = "Thiếu trường: arguments";
        return false;
    }

    const json& arguments = root.at("arguments");

    if (arguments.is_object() && arguments.contains("requests"))
    {
        return append_requests(arguments.at("requests"), invocation.requests, error);
    }

    // Chấp nhận arguments là request đơn / mảng request để caller thủ công
    // không bắt buộc phải bọc thêm { "requests": ... }.
    return append_requests(arguments, invocation.requests, error);
}

inline json make_response(const Invocation& invocation, bool ok, json results)
{
    return json{{"version", 1},
                {"tool", invocation.tool},
                {"call_id", invocation.call_id},
                {"ok", ok},
                {"results", std::move(results)}};
}

inline json make_error_response(const std::string& tool, const json& call_id, const std::string& code,
                                const std::string& message)
{
#if defined(HOMEGROWTH_MULTICALL_ENTRY)
    // This branch is compiled only for the opt-in single-image entrypoint.
    // The standalone edit_file.exe retains its existing code/message wire.
    const std::string type = code == "invalid_json"           ? "protocol_error"
                             : code == "toolcall_read_failed" ? "io_error"
                                                              : "validation_error";
    return json{{"version", 1},
                {"tool", tool},
                {"call_id", call_id},
                {"ok", false},
                {"results", json::array()},
                {"error",
                 {{"source", "edit_file"},
                  {"operation", "parse_request"},
                  {"type", type},
                  {"message", message},
                  {"data", json::array({{{"code", code}}})},
                  {"causes", json::array()}}}};
#else
    return json{{"version", 1},
                {"tool", tool},
                {"call_id", call_id},
                {"ok", false},
                {"results", json::array()},
                {"error", {{"code", code}, {"message", message}}}};
#endif
}
} // namespace toolcall_protocol
#if defined(HOMEGROWTH_MULTICALL_ENTRY)
#include <system_error>
#endif

using json = nlohmann::json;

namespace
{
constexpr const char* tool_name = "edit_file";

const char* to_string(fsystem::EditNote note)
{
    switch (note)
    {
    case fsystem::EditNote::none:
        return "none";
    case fsystem::EditNote::old_data_not_found:
        return "old_data_not_found";
    case fsystem::EditNote::old_data_appears_more_than_once:
        return "old_data_appears_more_than_once";
    case fsystem::EditNote::file_changed:
        return "file_changed";
    case fsystem::EditNote::old_data_occurrences_overlap:
        return "old_data_occurrences_overlap";
    case fsystem::EditNote::timeout:
        return "timeout";
    }

    return "unknown";
}

bool parse_item(const json& item, fsystem::EditRequest& out, std::string& error)
{
    for (const char* key : {"path", "old_content", "new_content"})
    {
        if (!item.contains(key) || !item.at(key).is_string())
        {
            error = std::string("Thiếu trường chuỗi: ") + key;
            return false;
        }
    }

    out.path = item.at("path").get<std::string>();
    out.old_content = item.at("old_content").get<std::string>();
    out.new_content = item.at("new_content").get<std::string>();
    return true;
}

int fail(const json& call_id, const std::string& code, const std::string& message, int exit_code = 2)
{
    std::cout << toolcall_protocol::make_error_response(tool_name, call_id, code, message).dump() << '\n';
    return exit_code;
}
} // namespace

int main(int argc, char* argv[])
{
    CLI::App app{"Batch file edit tool executable"};
    std::filesystem::path toolcall_path;
    bool toolcall_stdin = false;

    app.add_option("--toolcall", toolcall_path, "Đường dẫn JSON tool call");
    app.add_flag("--toolcall-stdin", toolcall_stdin, "Đọc JSON tool call từ stdin");
#if defined(HOMEGROWTH_MULTICALL_ENTRY)
    try
    {
        app.parse(argc, argv);
    }
    catch (const CLI::CallForHelp&)
    {
        std::cout << app.help();
        return 0;
    }
    catch (const CLI::ParseError& error)
    {
        return fail(nullptr, "invalid_argument", error.what());
    }
#else
    CLI11_PARSE(app, argc, argv);
#endif

    if (toolcall_path.empty() == !toolcall_stdin)
    {
        return fail(nullptr, "invalid_argument",
                    "Chọn đúng một trong --toolcall <path> hoặc --toolcall-stdin");
    }

    std::string input;
    if (toolcall_stdin)
    {
        input.assign(std::istreambuf_iterator<char>(std::cin), std::istreambuf_iterator<char>());
        if (std::cin.bad())
            return fail(nullptr, "toolcall_read_failed", "Lỗi khi đọc stdin");
    }
    else
    {
        std::ifstream input_stream(toolcall_path, std::ios::binary);
        if (!input_stream)
        {
            return fail(nullptr, "toolcall_read_failed", "Không đọc được file tool call");
        }
        input.assign(std::istreambuf_iterator<char>(input_stream), std::istreambuf_iterator<char>());
        if (input_stream.bad())
            return fail(nullptr, "toolcall_read_failed", "Lỗi khi đọc file tool call");
    }

    json root;
    try
    {
        root = json::parse(input);
    }
    catch (const std::exception& exception)
    {
        return fail(nullptr, "invalid_json", exception.what());
    }

    toolcall_protocol::Invocation invocation;
    std::string parse_error;

    if (!toolcall_protocol::parse_invocation(root, tool_name, invocation, parse_error))
    {
        const json call_id =
            root.is_object() && root.contains("call_id") ? root.at("call_id") : json(nullptr);
        return fail(call_id, "invalid_toolcall", parse_error);
    }

    if (invocation.requests.empty())
        return fail(invocation.call_id, "empty_requests", "Không có request nào");

    fsystem::EditRequests requests;
    requests.reserve(invocation.requests.size());

    for (std::size_t index = 0; index < invocation.requests.size(); ++index)
    {
        fsystem::EditRequest request;
        std::string error;

        if (!parse_item(invocation.requests[index], request, error))
        {
            return fail(invocation.call_id, "invalid_request",
                        "requests[" + std::to_string(index) + "]: " + error);
        }

        requests.push_back(std::move(request));
    }

    const fsystem::EditResults edit_results = fsystem::edit(requests);
    json results = json::array();
    bool all_ok = edit_results.size() == requests.size();

    for (std::size_t index = 0; index < requests.size(); ++index)
    {
        if (index >= edit_results.size())
        {
            all_ok = false;
#if defined(HOMEGROWTH_MULTICALL_ENTRY)
            results.push_back({{"path", requests[index].path.string()},
                               {"ok", false},
                               {"error",
                                {{"source", "edit_file"},
                                 {"operation", "edit"},
                                 {"type", "missing_result"},
                                 {"message", "Missing filesystem edit result"},
                                 {"data", json::array({{{"path", requests[index].path.string()}}})},
                                 {"causes", json::array()}}},
                               {"note", "missing_result"},
                               {"replace_attempted", false}});
#else
            results.push_back({{"path", requests[index].path.string()},
                               {"ok", false},
                               {"error", 0},
                               {"note", "missing_result"},
                               {"replace_attempted", false}});
#endif
            continue;
        }

        const fsystem::EditResult& result = edit_results[index];
        const bool item_ok = result.error == 0 && result.note == fsystem::EditNote::none;
        all_ok = all_ok && item_ok;

#if defined(HOMEGROWTH_MULTICALL_ENTRY)
        json item_error = nullptr;
        if (!item_ok)
        {
            json details = {{"path", result.path.string()},
                            {"note", to_string(result.note)},
                            {"replace_attempted", result.replace_attempted}};
            if (result.error != 0)
            {
                details["code"] = result.error;
                details["category"] = "win32";
            }
            item_error = {{"source", "edit_file"},
                          {"operation", "edit"},
                          {"type", result.error != 0 ? "system_error" : "edit_rejected"},
                          {"message", result.error != 0 ? "Filesystem edit failed" : to_string(result.note)},
                          {"data", json::array({std::move(details)})},
                          {"causes", json::array()}};
        }
        results.push_back({{"path", result.path.string()},
                           {"ok", item_ok},
                           {"error", std::move(item_error)},
                           {"note", to_string(result.note)},
                           {"replace_attempted", result.replace_attempted}});
#else
        results.push_back({{"path", result.path.string()},
                           {"ok", item_ok},
                           {"error", result.error},
                           {"note", to_string(result.note)},
                           {"replace_attempted", result.replace_attempted}});
#endif
    }

    std::cout << toolcall_protocol::make_response(invocation, all_ok, std::move(results)).dump() << '\n';

    // Request hợp lệ đã được xử lý: per-item filesystem errors nằm trong JSON.
    return 0;
}
