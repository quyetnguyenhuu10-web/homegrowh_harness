#include "main.h"
#include "../runtime_argv.h"

// The opt-in aggregate compiles the original edit_file main with a renamed
// symbol; all edits still execute through fsystem::edit.
int homegrowth_edit_file_entry(int argc, char** const argv);

namespace homegrowth
{
    int edit_file_main(int argc, wchar_t** argv)
    {
        runtime_argv arguments(argc, argv, "edit_file_arguments");
        return arguments.invoke(homegrowth_edit_file_entry);
    }
}
