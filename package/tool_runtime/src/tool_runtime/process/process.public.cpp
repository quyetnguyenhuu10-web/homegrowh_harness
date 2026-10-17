#include "process.h"
#include "validate_process.h"
#include "run_platform.h"

#include "../error/error.shared_leaf.h"
#include "../platform/path_text.shared_leaf.h"

#include <algorithm>

namespace tool_runtime::detail::process
{
    result run(
        const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory,
        const std::string& stdin_data,
        std::chrono::milliseconds timeout,
        std::size_t max_output_bytes)
    {
        result output;
        try
        {
            if (auto invalid = validate_process(executable, arguments, working_directory))
            {
                output.error = std::move(*invalid);
                return output;
            }
            output = run_platform(executable, arguments, working_directory, stdin_data, timeout, max_output_bytes);
            if (output.error)
            {
                output.error->data.push_back({
                    {"path", path_text(executable)},
                    {"working_directory", path_text(working_directory)}
                });
            }
        }
        catch (...)
        {
            append_error(output.error, current_exception_error("run_process"));
        }
        return output;
    }
}
