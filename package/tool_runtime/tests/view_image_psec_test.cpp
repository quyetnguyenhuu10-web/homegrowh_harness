#include <account_sandbox>
#include <nlohmann/json.hpp>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>
#include <algorithm>
#ifdef _WIN32
#include <Windows.h>
#endif

namespace fs = std::filesystem;
using json = nlohmann::json;

namespace
{
constexpr unsigned char png[] = {
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
    0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
    0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78,
    0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99,
    0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
};

struct fixture
{
    fs::path workspace;
    explicit fixture(fs::path p) : workspace(std::move(p)) { fs::create_directory(workspace); }
    ~fixture()
    {
        std::error_code error;
        fs::remove_all(workspace, error);
    }
};

json invoke(const fs::path& workspace, const char* path)
{
    const json arguments = {{"images", json::array({json{{"path", path}}})}};
    json call = {{"id", "psec-image"},
                 {"type", "function"},
                 {"function", {{"name", "view_image"}, {"arguments", arguments}}}};
    auto path_u8 = workspace.u8string();
    json input = {{"version", 1},
                  {"tool", "view_image"},
                  {"toolCall", call},
                  {"context", {{"repositoryPath", std::string(path_u8.begin(), path_u8.end())}}},
                  {"readFiles", json::array()}};
    account_sandbox::native_request req;
    req.workspace = workspace;
    req.working_directory = workspace;
    req.executable = fs::path(HH_NODE_EXE);
    req.arguments = {L"--preserve-symlinks", L"--preserve-symlinks-main",
                     fs::path(HH_TOOL_HOST_FILE).wstring()};
    req.read_only_paths = {L"C:/", L"D:/"};
    req.network = account_sandbox::network_access::none;
    req.stdin_data = input.dump();
    req.timeout_ms = 30000;
    const auto output = account_sandbox::run_native(req);
    if (!output.started || output.error || output.exit_code != 0)
    {
        if (output.error)
            std::cerr << "PSEC_NATIVE_ERROR " << json(*output.error).dump() << '\n';
        std::cerr << "PSEC_WORKER_EXIT " << output.exit_code << " stderr=" << output.stderr_text
                  << " stdout=" << output.stdout_text << '\n';
        throw std::runtime_error("PSEC Node tool worker failed to run");
    }
    return json::parse(output.stdout_text);
}
} // namespace

int main()
{
    try
    {
        const fs::path workspace =
            fs::current_path() / ("hh-view-image-psec-" + std::to_string(GetCurrentProcessId()));
        fixture temp(workspace);
        {
            std::ofstream stream(workspace / "image.png", std::ios::binary);
            stream.write(reinterpret_cast<const char*>(png), sizeof(png));
            if (!stream)
                throw std::runtime_error("Cannot seed PNG fixture");
        }
        const json response = invoke(workspace, "image.png");
        if (!response.at("ok").get<bool>())
        {
            std::cerr << "PSEC_IMAGE_ERROR " << response.dump() << '\n';
            return 1;
        }
        const json parts = response.at("result").at("content");
        if (!parts.is_array() || parts.size() != 2)
            throw std::runtime_error("Missing image content parts");
        const json metadata = json::parse(parts.at(0).at("text").get<std::string>());
        if (metadata != json{{"images", json::array({json{{"index", 0},
                                                          {"path", "image.png"},
                                                          {"mime_type", "image/png"},
                                                          {"width", 1},
                                                          {"height", 1}}})}})
            throw std::runtime_error("Image metadata must describe source and dimensions only");
        if (parts.at(0).at("text").get<std::string>().find("base64") != std::string::npos)
            throw std::runtime_error("Image bytes must not leak into model text");
        // Snapshot survives source deletion without creating an asset directory.
        fs::remove(workspace / "image.png");
        if (fs::exists(workspace / ".homegrowh"))
            throw std::runtime_error("view_image unexpectedly created an asset directory");
        if (parts.at(1).at("type") != "input_image" ||
            parts.at(1).at("image_url") !=
                "data:image/"
                "png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/"
                "iZk9HQAAAABJRU5ErkJggg==")
            throw std::runtime_error("Image bytes missing from result snapshot");
        const json outside = invoke(workspace, "../image.png");
        if (outside.at("ok").get<bool>())
            throw std::runtime_error("Workspace path traversal was accepted");
        std::cout << "VIEW_IMAGE_REAL_PSEC_PASS\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "VIEW_IMAGE_REAL_PSEC_FAILURE " << e.what() << '\n';
        return 1;
    }
}
