#pragma once
#include <cstddef>
#include <string>
#include <utility>
namespace shell::detail { std::pair<std::string,bool> output_tail(const std::string&,std::size_t,std::size_t); }
