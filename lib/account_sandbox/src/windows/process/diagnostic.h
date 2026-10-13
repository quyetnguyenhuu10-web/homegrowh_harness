#pragma once
#include <account_sandbox>
#include <exception>
#include <string_view>
namespace account_sandbox::detail
{
void write_runner_diagnostic(int, wchar_t**, std::string_view, const std::exception&) noexcept;
void append_runner_diagnostic(result&, const std::filesystem::path&);
}
