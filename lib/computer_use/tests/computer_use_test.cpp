#include <computer_use>

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <Windows.h>

#include <atomic>
#include <chrono>
#include <future>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>

namespace
{
    constexpr wchar_t window_class[] = L"ComputerUseIndependentUITest";
    constexpr wchar_t window_title[] = L"Computer Use Fixture 2026";
    std::atomic<int> invoked{0};

    void require(bool okay, const char* message)
    {
        if (!okay) throw std::runtime_error(message);
    }

    LRESULT CALLBACK procedure(HWND window, UINT message, WPARAM wparam, LPARAM lparam)
    {
        if (message == WM_COMMAND && LOWORD(wparam) == 101 && HIWORD(wparam) == BN_CLICKED)
        {
            ++invoked;
            return 0;
        }
        if (message == WM_CLOSE)
        {
            DestroyWindow(window);
            return 0;
        }
        if (message == WM_DESTROY)
        {
            PostQuitMessage(0);
            return 0;
        }
        return DefWindowProcW(window, message, wparam, lparam);
    }

    void gui(std::promise<HWND> ready)
    {
        HINSTANCE instance = GetModuleHandleW(nullptr);
        WNDCLASSW cls{};
        cls.lpfnWndProc = procedure;
        cls.hInstance = instance;
        cls.lpszClassName = window_class;
        if (!RegisterClassW(&cls))
        {
            ready.set_value(nullptr);
            return;
        }
        HWND window = CreateWindowExW(0, window_class, window_title,
            WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 430, 260,
            nullptr, nullptr, instance, nullptr);
        if (!window)
        {
            ready.set_value(nullptr);
            return;
        }
        const HWND button = CreateWindowExW(0, L"BUTTON", L"Apply",
            WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 15, 15, 120, 28,
            window, reinterpret_cast<HMENU>(static_cast<INT_PTR>(101)), instance, nullptr);
        const HWND edit = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", L"",
            WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL, 15, 58, 280, 28,
            window, reinterpret_cast<HMENU>(static_cast<INT_PTR>(102)), instance, nullptr);
        const HWND second_button = CreateWindowExW(0, L"BUTTON", L"Another",
            WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 150, 15, 120, 28,
            window, reinterpret_cast<HMENU>(static_cast<INT_PTR>(103)), instance, nullptr);
        if (!button || !edit || !second_button)
        {
            ready.set_value(nullptr);
            DestroyWindow(window);
            return;
        }
        ShowWindow(window, SW_SHOWNOACTIVATE);
        ready.set_value(window);
        MSG msg{};
        while (GetMessageW(&msg, nullptr, 0, 0) > 0)
        {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        UnregisterClassW(window_class, instance);
    }

    template <typename T>
    void require_valid_error(const computer_use::Result<T>& response,
        const std::string& operation, const std::string& type)
    {
        require(!response.value && response.error.has_value(), "Failure must have error and no value");
        require(response.error->source == "computer_use", "Error source mismatch");
        require(response.error->operation == operation, "Error operation mismatch");
        require(response.error->type == type, "Error type mismatch");
        const nlohmann::json serialized = *response.error;
        for (const auto* field : {"source", "operation", "type", "message", "data", "causes"})
            require(serialized.contains(field), "Error schema field missing");
        require(serialized.at("data").is_array(), "Error data must be array");
        require(serialized.at("causes").is_array(), "Error causes must be array");
    }
}

int main()
{
    std::promise<HWND> ready;
    auto future = ready.get_future();
    std::thread thread(gui, std::move(ready));
    const HWND window = future.get();
    if (!window)
    {
        if (thread.joinable()) thread.join();
        std::cerr << "Cannot create isolated Win32 UI fixture\n";
        return 1;
    }
    int exit_code = 0;
    try
    {
        const auto handle = static_cast<computer_use::WindowHandle>(reinterpret_cast<std::uintptr_t>(window));
        const auto listed = computer_use::list_windows();
        require(static_cast<bool>(listed), "list_windows failed");
        bool found_window = false;
        for (const auto& item : *listed.value)
            if (item.handle == handle && item.title == "Computer Use Fixture 2026")
                found_window = true;
        require(found_window, "Fixture window missing in enumeration");
        const auto details = computer_use::get_window(handle);
        require(static_cast<bool>(details), "get_window failed for fixture HWND");
        require(details.value->process_id == GetCurrentProcessId(), "Wrong process ID from get_window");
        const auto app_windows = computer_use::list_app_windows(GetCurrentProcessId());
        require(static_cast<bool>(app_windows), "list_app_windows failed");
        bool fixture_in_app = false;
        for (const auto& item : *app_windows.value) fixture_in_app |= item.handle == handle;
        require(fixture_in_app, "list_app_windows did not contain fixture");
        const auto apps = computer_use::list_apps();
        require(static_cast<bool>(apps), "list_apps failed");
        bool fixture_in_apps = false;
        for (const auto& app : *apps.value)
            if (app.process_id == GetCurrentProcessId())
                for (const auto& item : app.windows) fixture_in_apps |= item.handle == handle;
        require(fixture_in_apps, "list_apps did not group current process window");

        const auto rect = computer_use::window_bounds(handle);
        require(static_cast<bool>(rect) && rect.value->width > 0 && rect.value->height > 0,
            "window_bounds failed");
        const auto state = computer_use::get_window_state(handle);
        require(static_cast<bool>(state) && state.value->accessibility.has_value(),
            "get_window_state did not return accessibility data");
        require(!state.value->screenshot.has_value(), "Screenshot must be opt-in");
        computer_use::StateOptions image_options{};
        image_options.include_text = false;
        image_options.include_screenshot = true;
        const auto image_state = computer_use::get_window_state(handle, image_options);
        require(static_cast<bool>(image_state) && !image_state.value->accessibility.has_value()
            && image_state.value->screenshot.has_value(), "Explicit screenshot state options failed");
        const auto window_image = computer_use::capture_window(handle);
        require(static_cast<bool>(window_image) && window_image.value->bmp.size() > 54,
            "PrintWindow capture did not return BMP bytes");

        const auto inspected = computer_use::inspect(handle, 3, 32);
        require(static_cast<bool>(inspected), "UIA inspect failed");
        require(!inspected.value->truncated, "Tiny fixture must not be truncated");
        require(inspected.value->elements.size() >= 4, "UIA tree did not expose controls");
        const auto bounded = computer_use::inspect(handle, 0, 1);
        require(static_cast<bool>(bounded) && bounded.value->elements.size() == 1
            && bounded.value->truncated, "Inspect limit contract violated");
        require_valid_error(computer_use::inspect(handle, 2, 0), "inspect", "validation_error");

        computer_use::Selector button;
        button.automation_id = "101";
        const auto button_matches = computer_use::find(handle, button);
        require(static_cast<bool>(button_matches) && button_matches.value->size() == 1,
            "Native BUTTON UIA automation id not found");
        require(button_matches.value->front().name == "Apply", "Wrong button selected");
        computer_use::Selector edit;
        edit.automation_id = "102";
        const auto set = computer_use::act(handle, edit,
            {computer_use::ActionKind::set_value, "Việt Nam / UTF-8"});
        require(static_cast<bool>(set), "UIA ValuePattern::SetValue failed");
        const auto value = computer_use::read_value(handle, edit);
        require(static_cast<bool>(value) && *value.value == "Việt Nam / UTF-8", "UIA value roundtrip failed");
        // Native EDIT exposes ValuePattern but not necessarily TextPattern.
        // There must be no hidden fallback from one pattern to the other.
        const auto text_value = computer_use::read_text(handle, edit, 128);
        if (text_value)
            require(text_value.value->find("Việt Nam / UTF-8") != std::string::npos,
                "TextPattern returned incorrect text");
        else
            require_valid_error(text_value, "read_text", "unsupported_operation");

        const auto invoke = computer_use::act(handle, button, {computer_use::ActionKind::invoke, ""});
        if (!invoke && invoke.error)
            throw std::runtime_error("UIA InvokePattern returned: " + nlohmann::json(*invoke.error).dump());
        require(static_cast<bool>(invoke), "UIA InvokePattern returned no value");
        // The UI fixture has its own message loop. Invoke() may return before
        // that loop dispatches the control's WM_COMMAND; only the test waits.
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
        while (invoked.load() == 0 && std::chrono::steady_clock::now() < deadline)
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        require(invoked.load() == 1, "UIA InvokePattern did not activate native button");

        computer_use::Selector broad;
        broad.control_type = 50000; // UIA_ButtonControlTypeId
        require_valid_error(computer_use::act(handle, broad, {computer_use::ActionKind::invoke, ""}),
            "act", "ambiguous_target");
        require_valid_error(computer_use::read_value(handle, button), "read_value", "unsupported_operation");
        require_valid_error(computer_use::read_text(handle, edit, 0), "read_text", "validation_error");
        require_valid_error(computer_use::select_text(handle, edit, ""), "select_text", "validation_error");
        const auto secondary = computer_use::perform_secondary_action(handle, button,
            computer_use::SecondaryAction::scroll_down);
        require_valid_error(secondary, "perform_secondary_action", "dependency_error");
        require(secondary.error->causes.size() == 1
            && secondary.error->causes[0].type == "unsupported_operation",
            "Secondary action discarded the lower-level unsupported pattern cause");
        require_valid_error(computer_use::scroll(handle, button,
            computer_use::ScrollStep::none, computer_use::ScrollStep::none), "scroll", "validation_error");
        require_valid_error(computer_use::scroll(handle, button,
            computer_use::ScrollStep::none, computer_use::ScrollStep::small_increment),
            "scroll", "unsupported_operation");
        require_valid_error(computer_use::find(handle, {}), "find", "validation_error");
        require_valid_error(computer_use::act(handle, button, {computer_use::ActionKind::invoke, "unexpected"}),
            "act", "validation_error");
        require_valid_error(computer_use::inspect(0), "inspect", "not_found");
        require_valid_error(computer_use::click_at({INT32_MAX, INT32_MAX}), "click_at", "validation_error");
        require_valid_error(computer_use::get_window(0), "get_window", "not_found");
        require_valid_error(computer_use::window_bounds(0), "window_bounds", "not_found");
        require_valid_error(computer_use::activate_window(0), "activate_window", "not_found");
        require_valid_error(computer_use::capture_window(0), "capture_window", "not_found");
        require_valid_error(computer_use::list_app_windows(0), "list_app_windows", "validation_error");
        require_valid_error(computer_use::launch_app({}), "launch_app", "validation_error");
        require_valid_error(computer_use::launch_app({"relative.exe", {}, {}}),
            "launch_app", "validation_error");
        require_valid_error(computer_use::move_mouse({INT32_MAX, INT32_MAX}),
            "move_mouse", "validation_error");
        require_valid_error(computer_use::mouse_click({INT32_MAX, INT32_MAX}),
            "mouse_click", "validation_error");
        require_valid_error(computer_use::mouse_click({0, 0}, computer_use::MouseButton::left, 0),
            "mouse_click", "validation_error");
        require_valid_error(computer_use::mouse_drag({INT32_MAX, INT32_MAX}, {0, 0}),
            "mouse_drag", "validation_error");
        require_valid_error(computer_use::mouse_scroll({0, 0}, 0, 0),
            "mouse_scroll", "validation_error");
        require_valid_error(computer_use::press_key("CTRL+"), "press_key", "validation_error");
        require_valid_error(computer_use::press_key("CTRL+CTRL+A"), "press_key", "validation_error");
        require_valid_error(computer_use::press_key("unknownkey"), "press_key", "validation_error");
        require_valid_error(computer_use::type_text(""), "type_text", "validation_error");
        const auto cursor = computer_use::cursor_position();
        require(static_cast<bool>(cursor), "GetPhysicalCursorPos failed");

        const auto desktop = computer_use::desktop_bounds();
        require(static_cast<bool>(desktop), "desktop_bounds failed");
        require(desktop.value->width >= 16 && desktop.value->height >= 16, "Desktop too small for fixture");
        require_valid_error(computer_use::capture_region({desktop.value->x, desktop.value->y, 0, 16}),
            "capture_region", "validation_error");
        const auto snapshot = computer_use::capture_region({desktop.value->x, desktop.value->y, 16, 16});
        require(static_cast<bool>(snapshot), "GDI capture_region failed");
        require(snapshot.value->width == 16 && snapshot.value->height == 16
            && snapshot.value->bmp.size() == 14 + 40 + 16 * 16 * 4
            && snapshot.value->bmp[0] == 'B' && snapshot.value->bmp[1] == 'M',
            "Capture must contain a complete BMP header and pixel bytes");
        const auto png = computer_use::encode_png(*snapshot.value);
        require(static_cast<bool>(png), "WIC encode_png failed");
        constexpr unsigned char png_magic[]{137, 80, 78, 71, 13, 10, 26, 10};
        require(png.value->size() > sizeof(png_magic), "PNG output is too small");
        for (std::size_t i = 0; i < sizeof(png_magic); ++i)
            require((*png.value)[i] == png_magic[i], "WIC PNG signature mismatch");
        computer_use::Capture malformed;
        require_valid_error(computer_use::encode_png(malformed), "encode_png", "validation_error");

        const auto point = computer_use::clickable_point(handle, button);
        require(static_cast<bool>(point), "UIA clickable point unavailable for visible native BUTTON");

        std::cout << "computer_use UIA, selection, actions, UTF-8, errors and explicit fallback tests passed\n";
    }
    catch (const std::exception& ex)
    {
        std::cerr << ex.what() << '\n';
        exit_code = 1;
    }
    PostMessageW(window, WM_CLOSE, 0, 0);
    thread.join();
    return exit_code;
}
