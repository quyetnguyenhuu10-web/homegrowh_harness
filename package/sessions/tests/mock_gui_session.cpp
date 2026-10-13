#include <session>
#include <secrets>
#include <nlohmann/json.hpp>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>

int main(int argc, char** argv)
{
    if (argc != 5)
    {
        std::cerr << "Usage: sessions_mock_gui <workspace> <runtime.toml> <tools.json> <endpoint>\n";
        return 2;
    }
    const std::string signature = "hh/mock-gui-local";
    try
    {
        auto set = secrets::set_session(signature, "local-fixture");
        if (set.error) throw sessions::ErrorException(std::move(*set.error));
        std::ifstream input(argv[3]);
        if (!input) throw std::runtime_error("Could not read tool definitions");

        sessions::SessionConfig config;
        config.credential_signature = signature;
        config.session_current = {{"messages", nlohmann::json::array(
            {{{"role", "user"}, {"content", "Create and launch GUI through Terminal."}}})}};
        config.tool_definitions = nlohmann::json::parse(input);
        config.provider = sessions::TransportProvider::openai;
        config.endpoint = argv[4];
        config.model_id = "hh-gui-mock";
        config.context_limit = 100000;
        config.compact_threshold = 90000;
        config.tool_result_timeout_ms = 20000;
        config.session_timeout_ms = 130000;
        config.compaction_prompt = "summarize";
        config.workspace_path = argv[1];
        config.settings_path = argv[2];
        config.filesystem_access = sandbox::filesystem_access::read_write;
        config.network_access = sandbox::network_access::none;
        config.apply = false;

        const auto result = sessions::loop(std::move(config));
        std::cout << "SESSION_SUCCESS_HISTORY_SIZE=" << result.history.size() << '\n';
        if (!result.history.empty() && result.history.back().contains("content"))
            std::cout << "SESSION_FINAL=" << result.history.back().at("content") << '\n';
        return 0;
    }
    catch (const sessions::ErrorException& error)
    {
        std::cerr << nlohmann::json(error.error()).dump(2) << '\n';
        return 1;
    }
    catch (const std::exception& error)
    {
        std::cerr << "MOCK_SESSION_ERROR=" << error.what() << '\n';
        return 1;
    }
}
