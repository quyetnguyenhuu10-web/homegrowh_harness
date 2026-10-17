#include "strip_ansi.h"
#include <regex>
namespace shell::detail {
        std::string strip_ansi(const std::string& input)
        {
            static const std::regex csi("\x1b\\[[0-?]*[ -/]*[@-~]");
            static const std::regex osc("\x1b\\][^\x07\x1b]*(\x07|\x1b\\\\)");
            return std::regex_replace(std::regex_replace(input, osc, ""), csi, "");
        }

}
