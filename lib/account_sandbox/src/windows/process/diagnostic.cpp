#include <account_sandbox>
#include "error/error.h"
#include "windows/resource.h"
#include "windows/identity/identity.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <bcrypt.h>
#include <array>
#include <fstream>
#include <sstream>
#include <iomanip>
#include <cstring>
#include <memory>
#include <vector>
#include "diagnostic.h"
namespace account_sandbox::detail
{
void write_runner_diagnostic(int argc, wchar_t** argv,
    std::string_view stage, const std::exception& error) noexcept
{
    // The credentialed runner cannot inherit a parent stdout pipe via
    // CreateProcessWithLogonW. Record only the stage, Win32 code and
    // exception type/message in the isolated workspace fixture.
    // Never record the command line or account credentials.
    if (argc < 5 || !argv || !argv[4]) return;
    try
    {
        const auto destination = std::filesystem::path(argv[4]) /
            L"account_sandbox_runner_diagnostic.txt";
        std::ofstream output(destination, std::ios::binary | std::ios::trunc);
        if (!output) return;
        const auto* win32 = dynamic_cast<const failure*>(&error);
        std::string sanitized = error.what();
        for (char& c : sanitized)
            if (c == '\r' || c == '\n') c = ' ';
        output << "stage=" << stage << '\n'
            << "win32=" << (win32 ? win32->code : 0) << '\n'
            << "message=" << sanitized << '\n'
            << "error=" << nlohmann::json(capture_error(error)).dump() << '\n';
    }
    catch (...) { /* Diagnostics must not replace the original failure. */ }
}

void append_runner_diagnostic(result& output,
    const std::filesystem::path& workspace)
{
    const auto report = workspace / L"account_sandbox_runner_diagnostic.txt";
    std::ifstream stream(report, std::ios::binary);
    if (!stream)
    {
        if (output.exit_code == 120)
            output.message += "; runner_diagnostic_unavailable (check workspace write access)";
        return;
    }
    std::string line;
    while (std::getline(stream, line))
    {
        if (line.starts_with("error="))
        {
            try
            {
                auto cause = nlohmann::json::parse(line.substr(6)).get<Error>();
                for (const auto& fact : cause.data)
                    if (fact.is_object() && fact.contains("code") && fact["code"].is_number_integer())
                    { output.native_error = fact["code"].get<DWORD>(); break; }
                if (output.error) output.error->causes.push_back(std::move(cause));
            }
            catch (const std::exception& error)
            { if (output.error) output.error->causes.push_back(capture_error(error)); }
        }
        if (line.starts_with("win32="))
        {
            try { output.native_error = static_cast<DWORD>(std::stoul(line.substr(6))); }
            catch (const std::exception&) { /* Preserve any existing code. */ }
        }
        if (line.starts_with("stage=") || line.starts_with("message="))
            output.message += "; runner_" + line;
    }
}
}
