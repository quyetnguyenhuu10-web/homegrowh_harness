#include <tool/tool_worker.h>
#include <error/error.h>
#include <iostream>
int main()
{
    try
    {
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
