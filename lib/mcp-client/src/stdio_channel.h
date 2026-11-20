#pragma once

#include <mcp_client>

#include <memory>
#include <string>

namespace mcp_client::detail
{
// Owns exactly one spawned stdio MCP server process and its pipe ends.
class StdioChannel
{
  public:
    static Result<std::unique_ptr<StdioChannel>> start(const ServerConfig& config);
    ~StdioChannel();
    StdioChannel(const StdioChannel&) = delete;
    StdioChannel& operator=(const StdioChannel&) = delete;
    Result<void> write_line(const std::string& line);
    // 0 means no receive deadline; only the handshake supplies a timeout.
    Result<std::string> read_line(std::uint32_t timeout_ms);
    Result<void> stop();

  private:
    StdioChannel() = default;
#ifdef _WIN32
    void* process_ = nullptr;
    void* input_ = nullptr;
    void* output_ = nullptr;
#else
    int pid_ = -1;
    int input_ = -1;
    int output_ = -1;
#endif
    std::string buffered_;
    bool stopped_ = false;
};
} // namespace mcp_client::detail
