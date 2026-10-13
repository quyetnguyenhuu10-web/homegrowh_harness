#include "stdio_bridge.h"
#include "stdio_io.h"
namespace account_sandbox::detail
{
    void stdio_bridge::control_terminal(std::stop_token token) noexcept
    {
        try {
            io_stop stopped(token);
            const auto transfer = [&](void* data, DWORD bytes, bool write) {
                auto* cursor = static_cast<char*>(data);
                while (bytes) {
                    const auto count = pipe_transfer(pipes_[3].get(), cursor, bytes, write, stopped.event.get());
                    if (!count) invalid("PTY control pipe closed during a frame");
                    cursor += count; bytes -= count;
                }
            };
            DWORD pid = 0;
            transfer(&pid, sizeof(pid), false);
            const auto& terminal = *request_.terminal;
            if (terminal.started.write) {
                auto notified = terminal.started.write(terminal.started.context, pid);
                if (notified.error) throw ErrorException(std::move(*notified.error));
                if (!notified) invalid("PTY startup callback returned no value or error");
            }
            while (!token.stop_requested() && terminal.control_source.read) {
                auto instruction = terminal.control_source.read(terminal.control_source.context, token);
                if (instruction.error) throw ErrorException(std::move(*instruction.error));
                if (!instruction.value) invalid("PTY control callback returned no value or error");
                if (!*instruction.value) break;
                const auto& control = **instruction.value;
                std::array<std::uint32_t, 3> frame{static_cast<std::uint32_t>(control.kind),
                    control.size.columns, control.size.rows};
                transfer(frame.data(), sizeof(frame), true);
                std::uint32_t hr = 0;
                transfer(&hr, sizeof(hr), false);
                auto status = static_cast<LONG>(hr) < 0
                    ? Result<void>::failure(native_error(control.kind == terminal_control_kind::kill
                        ? "TerminateJobObject" : "ResizePseudoConsole", hr, "hresult"))
                    : Result<void>::success();
                if (terminal.control_sink.write) {
                    auto delivered = terminal.control_sink.write(terminal.control_sink.context, std::move(status));
                    if (delivered.error) throw ErrorException(std::move(*delivered.error));
                    if (!delivered) invalid("PTY control sink returned no value or error");
                } else if (status.error) throw ErrorException(std::move(*status.error));
            }
        } catch (const ErrorException& error) {
            if (!token.stop_requested() || error.error().type != "cancelled") add_error(error);
        } catch (const std::exception& error) { add_error(error); }
    }
}
