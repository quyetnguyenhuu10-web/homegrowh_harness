#pragma once

#include <secrets>
#include <exception>
#include <utility>

namespace tool_dispatcher
{
using Error = secrets::Error;
template <class T> using Result = secrets::Result<T>;

class ErrorException final : public std::exception
{
public:
    explicit ErrorException(Error error) : error_(std::move(error)) {}
    const char* what() const noexcept override { return error_.message.c_str(); }
    const Error& error() const noexcept { return error_; }
private:
    Error error_;
};
}
