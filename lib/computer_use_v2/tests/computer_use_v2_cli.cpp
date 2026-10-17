#include <computer_use_v2>

#include <Windows.h>

#include <charconv>
#include <iostream>
#include <limits>
#include <string>
#include <string_view>

namespace
{
    void print_error(const computer_use_v2::Error& error)
    {
        std::cerr << nlohmann::json(error).dump(2) << '\n';
    }

    bool parse_index(std::string_view text, std::size_t& value)
    {
        if (text.empty()) return false;
        const char* first = text.data();
        const char* last = text.data() + text.size();
        const auto result = std::from_chars(first, last, value);
        return result.ec == std::errc{} && result.ptr == last;
    }

    void print_elements(const computer_use_v2::Inspection& inspection)
    {
        std::cout << "\nElements (" << inspection.elements.size();
        if (inspection.truncated) std::cout << ", truncated";
        std::cout << "):\n";
        for (const auto& element : inspection.elements)
        {
            std::cout << "  [" << element.index << "] "
                      << "depth=" << element.depth
                      << " type=" << (element.localized_control_type.empty()
                            ? std::to_string(element.reference.control_type)
                            : element.localized_control_type)
                      << " name=\"" << element.reference.name << "\""
                      << " id=\"" << element.reference.automation_id << "\""
                      << " class=\"" << element.reference.class_name << "\""
                      << (element.enabled ? "" : " DISABLED")
                      << (element.offscreen ? " OFFSCREEN" : "") << '\n';
        }
    }
}

int main(int argc, char** argv)
{
    if (!computer_use_v2::register_session())
    {
        std::cerr << "Cannot register interactive Computer Use session\n";
        return 3;
    }
    SetConsoleOutputCP(CP_UTF8);
    SetConsoleCP(CP_UTF8);

    const auto windows = computer_use_v2::scan_windows(true);
    if (!windows)
    {
        print_error(*windows.error);
        return 1;
    }

    std::cout << "Visible top-level windows:\n";
    for (std::size_t index = 0; index < windows.value->size(); ++index)
    {
        const auto& window = (*windows.value)[index];
        std::cout << "  [" << index << "] " << (window.foreground ? "* " : "  ")
                  << window.title << "  (pid=" << window.process_id
                  << ", hwnd=0x" << std::hex << window.handle << std::dec << ")\n";
    }

    if (argc > 1 && std::string_view(argv[1]) == "--list") return 0;
    if (windows.value->empty())
    {
        std::cerr << "No visible windows found.\n";
        return 1;
    }

    std::cout << "\nChoose window index: ";
    std::string input;
    if (!std::getline(std::cin, input)) return 0;
    std::size_t window_index = 0;
    if (!parse_index(input, window_index) || window_index >= windows.value->size())
    {
        std::cerr << "Invalid window index.\n";
        return 2;
    }

    const auto selected = (*windows.value)[window_index];
    std::cout << "Selected: " << selected.title << "\n";

    for (;;)
    {
        const auto inspection = computer_use_v2::list_elements(selected.handle, 8, 500);
        if (!inspection)
        {
            print_error(*inspection.error);
            return 1;
        }
        print_elements(*inspection.value);

        std::cout << "\nElement index to CLICK with real mouse input (r=rescan, q=quit): ";
        if (!std::getline(std::cin, input)) break;
        if (input == "q" || input == "Q") break;
        if (input == "r" || input == "R") continue;

        std::size_t element_index = 0;
        if (!parse_index(input, element_index) || element_index >= inspection.value->elements.size())
        {
            std::cout << "Invalid element index.\n";
            continue;
        }

        const auto& element = inspection.value->elements[element_index];
        computer_use_v2::Target target{element.reference};
        computer_use_v2::Action action;
        action.kind = computer_use_v2::Action::Kind::left;
        const auto clicked = computer_use_v2::computer_use(selected.handle, target, action);
        if (!clicked)
        {
            print_error(*clicked.error);
            continue;
        }
        std::cout << "Window pinned and physical click sent. Rescanning current UI tree...\n";
    }

    return 0;
}
