#include "include/homegrowth_runtime_argv.h"
#include "include/homegrowth_error.h"

#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}

template <class Run> void invalid_vector(Run run)
{
    bool rejected = false;
    try
    {
        run();
    }
    catch (const account_sandbox::ErrorException& error)
    {
        const auto& failure = error.error();
        rejected = failure.source == "homegrowth_harness" && failure.operation == "argv_fixture" &&
                   failure.type == "invalid_argument" && failure.causes.empty();
    }
    require(rejected, "invalid argv lost its validation failure");
}
} // namespace

int main()
{
    try
    {
        wchar_t executable[] = L"fixture.exe";
        wchar_t empty[] = L"";
        wchar_t unicode[] = L"hello \u2603 \U0001F600";
        wchar_t* input[]{executable, empty, unicode};
        homegrowth::runtime_argv arguments(3, input, "argv_fixture");
        const int result = arguments.invoke(
            +[](int argc, char** argv)
            {
                require(argc == 3 && argv && argv[argc] == nullptr, "argv count or terminator changed");
                require(std::string(argv[0]) == "fixture.exe" && std::string(argv[1]).empty(),
                        "empty or ordinary argument changed");
                require(std::string(argv[2]) == "hello \xE2\x98\x83 \xF0\x9F\x98\x80",
                        "UTF-16 conversion lost non-ASCII or surrogate-pair bytes");
                return 37;
            });
        require(result == 37, "entry return code was not forwarded");
        homegrowth::runtime_argv no_arguments(0, nullptr, "argv_fixture");
        require(no_arguments.invoke(+[](int argc, char** argv)
                                    { return argc == 0 && argv && argv[0] == nullptr ? 11 : 0; }) == 11,
                "empty argv contract changed");
        invalid_vector([] { homegrowth::runtime_argv arguments(-1, nullptr, "argv_fixture"); });
        invalid_vector([] { homegrowth::runtime_argv arguments(1, nullptr, "argv_fixture"); });
        wchar_t* null_element[]{nullptr};
        invalid_vector([&] { homegrowth::runtime_argv arguments(1, null_element, "argv_fixture"); });
        wchar_t invalid_utf16[]{static_cast<wchar_t>(0xD800), 0};
        wchar_t* invalid_input[]{invalid_utf16};
        bool rejected_unicode = false;
        try
        {
            homegrowth::runtime_argv invalid(1, invalid_input, "argv_fixture");
        }
        catch (const account_sandbox::ErrorException& error)
        {
            const auto& failure = error.error();
            rejected_unicode = failure.source == "homegrowth_harness" && failure.type == "system_error" &&
                               failure.operation == "WideCharToMultiByte(runtime arguments)" &&
                               failure.causes.empty() &&
                               failure.data.at(0).at("code") == ERROR_NO_UNICODE_TRANSLATION &&
                               failure.data.at(0).at("category") == "win32";
        }
        require(rejected_unicode, "invalid UTF-16 lost native error identity");
        std::cout << "Runtime argv UTF-8, validation and native-error contract PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
