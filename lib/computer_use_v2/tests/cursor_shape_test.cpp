#include <computer_use_v2>

#include <Windows.h>

#include <iostream>
#include <string>

int main()
{
    auto invalid_type = computer_use_v2::set_cursor_shape(L"cursor.png");
    if (invalid_type || !invalid_type.error ||
        invalid_type.error->type != "validation_error")
    {
        std::cerr << "Cursor extension validation failed\n";
        return 1;
    }

    auto escaping = computer_use_v2::set_cursor_shape(L"..\\outside.cur");
    if (escaping || !escaping.error ||
        escaping.error->type != "validation_error")
    {
        std::cerr << "Cursor path traversal validation failed\n";
        return 2;
    }

    {
        auto scope = computer_use_v2::set_cursor_shape();
        if (!scope)
        {
            std::cerr << "Bibata cursor load/apply failed: " << scope.error->message
                      << " (code " << scope.error->data[0].value("code", 0) << ")\n";
            return 3;
        }
        // The live OS cursor is now replaced. Scope exit restores the user's
        // configured theme, including exceptions and early returns.
    }

    auto subsequent = computer_use_v2::set_cursor_shape();
    if (!subsequent)
    {
        std::cerr << "Cursor style lease was not released\n";
        return 4;
    }
    // All 14 original cursor roles must install successfully, including the
    // .ani busy/work cursor files. The RAII lease restores the user scheme.
    subsequent.value.reset();
    {
        auto full_scheme = computer_use_v2::set_cursor_theme();
        if (!full_scheme)
        {
            std::cerr << "Bibata Extra Large full scheme failed: "
                      << full_scheme.error->message << '\n';
            return 5;
        }
        // Reproduce Windows/another app discarding the installed global
        // cursor scheme while the RAII lease and session remain active.
        if (!SystemParametersInfoW(SPI_SETCURSORS, 0, nullptr, SPIF_SENDCHANGE))
            return 7;
        if (!full_scheme.value->refresh_theme())
        {
            std::cerr << "Could not re-apply Bibata under an active RAII lease\n";
            return 8;
        }
    }
    auto again = computer_use_v2::set_cursor_shape();
    if (!again)
    {
        std::cerr << "Cursor lease was not released after theme scope\n";
        return 6;
    }

    std::cout << "CURSOR_SHAPE_PASS: Bibata Extra Large .cur/.ani scheme applied and RAII restored\n";
    return 0;
}
