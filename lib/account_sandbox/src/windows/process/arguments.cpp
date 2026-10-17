#include "arguments.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <bcrypt.h>
#include <array>
#include <sstream>
#include <iomanip>
#include <cstring>
#include <memory>
namespace account_sandbox::detail
{
namespace
{
    // The argument payload owns its temporary file and DACL descriptor.
    // Keep their cleanup in this leaf so no internal resource helper is needed.
    struct close_argument_handle
    {
        void operator()(void* value) const noexcept
        {
            if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(value))
                record_cleanup("CloseHandle(runner argument payload)", GetLastError());
        }
    };
    using argument_handle = std::unique_ptr<void, close_argument_handle>;

    struct free_argument_descriptor
    {
        void operator()(void* value) const noexcept
        {
            if (value && LocalFree(value))
                record_cleanup("LocalFree(runner argument descriptor)", GetLastError());
        }
    };
    using argument_descriptor = std::unique_ptr<void, free_argument_descriptor>;
}

constexpr char runner_payload_magic[8]{'H', 'H', 'A', 'R', 'G', 'V', '0', '1'};
constexpr std::uint32_t max_runner_arguments = 4096;
constexpr std::uint64_t max_runner_payload_bytes = 16ULL * 1024 * 1024;

void write_bytes(HANDLE destination, const void* source, DWORD count)
{
    DWORD written = 0;
    if (!WriteFile(destination, source, count, &written, nullptr))
        fail("WriteFile(runner argument payload)");
    if (written != count) throw ErrorException({"account_sandbox", "write_runner_arguments",
        "short_io", "WriteFile transferred fewer bytes than requested",
        {{{"api", "WriteFile"}, {"requested", count}, {"transferred", written}}}, {}});
}

struct runner_argument_file_state
{
    std::filesystem::path path;
    bool created = false;

    runner_argument_file_state(const std::filesystem::path& workspace,
        const std::wstring& host_sid, const std::wstring& sandbox_sid,
        const std::vector<std::wstring>& args)
    {
        if (args.size() > max_runner_arguments)
            invalid("Too many runner arguments");
        std::uint64_t total = sizeof(runner_payload_magic) + sizeof(std::uint32_t);
        for (const auto& arg : args)
        {
            if (arg.find(L'\0') != std::wstring::npos)
                invalid("Runner arguments may not contain NUL");
            total += sizeof(std::uint32_t) + arg.size() * sizeof(wchar_t);
            if (total > max_runner_payload_bytes)
                invalid("Runner argument payload exceeds 16 MiB");
        }

        // Protect command parameters against modification by the
        // sandbox account. It only receives FILE_GENERIC_READ; the
        // caller retains full control. The file lives inside the
        // new diagnostic workspace and is deleted after runner exit.
        const std::wstring sddl = L"D:P(A;;FA;;;" + host_sid +
            L")(A;;FR;;;" + sandbox_sid + L")(A;;FA;;;SY)";
        PSECURITY_DESCRIPTOR descriptor = nullptr;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr))
            fail("ConvertStringSecurityDescriptorToSecurityDescriptorW(runner arguments)");
        argument_descriptor owned_descriptor(descriptor);
        SECURITY_ATTRIBUTES security{sizeof(security), descriptor, FALSE};

        std::array<unsigned char, 16> random{};
        const auto random_status = BCryptGenRandom(nullptr, random.data(),
            static_cast<ULONG>(random.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
        if (random_status < 0) nt_fail("BCryptGenRandom(runner arguments)", random_status);
        std::wostringstream name;
        name << L".hh_runner_argv_" << std::hex << std::setfill(L'0');
        for (auto byte : random) name << std::setw(2) << static_cast<unsigned>(byte);
        name << L".bin";
        path = workspace / name.str();
        argument_handle output(CreateFileW(path.c_str(), GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_DELETE, &security, CREATE_NEW,
            FILE_ATTRIBUTE_TEMPORARY, nullptr));
        if (!output || output.get() == INVALID_HANDLE_VALUE)
            fail("CreateFileW(runner argument payload)");
        created = true;
        try
        {
            write_bytes(output.get(), runner_payload_magic,
                static_cast<DWORD>(sizeof(runner_payload_magic)));
            const auto count = static_cast<std::uint32_t>(args.size());
            write_bytes(output.get(), &count, sizeof(count));
            for (const auto& arg : args)
            {
                const auto length = static_cast<std::uint32_t>(arg.size());
                write_bytes(output.get(), &length, sizeof(length));
                if (length)
                    write_bytes(output.get(), arg.data(),
                        static_cast<DWORD>(length * sizeof(wchar_t)));
            }
            if (!FlushFileBuffers(output.get()))
                fail("FlushFileBuffers(runner argument payload)");
        }
        catch (...)
        {
            output.reset();
            if (!DeleteFileW(path.c_str())) record_cleanup("DeleteFileW(partial runner arguments)", GetLastError());
            created = false;
            throw;
        }
    }
    runner_argument_file_state(const runner_argument_file_state&) = delete;
    runner_argument_file_state& operator=(const runner_argument_file_state&) = delete;
    ~runner_argument_file_state()
    { if (created && !DeleteFileW(path.c_str())) record_cleanup("DeleteFileW(runner arguments)", GetLastError()); }
};

std::vector<std::wstring> read_runner_arguments(
    const std::filesystem::path& workspace,
    const std::filesystem::path& payload_path)
{
    // The trusted runner loads data only from its assigned workspace;
    // the host created it with a protected DACL before account logon.
    if (payload_path.parent_path() != workspace ||
        !payload_path.filename().wstring().starts_with(L".hh_runner_argv_") ||
        payload_path.extension() != L".bin")
        invalid("Invalid runner argument payload path");
    argument_handle source(CreateFileW(payload_path.c_str(), GENERIC_READ, FILE_SHARE_READ,
        nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (!source || source.get() == INVALID_HANDLE_VALUE)
        fail("CreateFileW(read runner arguments)", payload_path);
    BY_HANDLE_FILE_INFORMATION metadata{};
    if (!GetFileInformationByHandle(source.get(), &metadata))
        fail("GetFileInformationByHandle(runner arguments)", payload_path);
    if ((metadata.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) ||
        metadata.nNumberOfLinks > 1) invalid("Runner argument payload must be a regular unlinked file", payload_path);
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(source.get(), &size)) fail("GetFileSizeEx(runner arguments)", payload_path);
    if (size.QuadPart < 0 || static_cast<std::uint64_t>(size.QuadPart) > max_runner_payload_bytes)
        invalid("Invalid runner argument payload size", payload_path);
    auto remaining = static_cast<std::uint64_t>(size.QuadPart);
    const auto read = [&](void* destination, DWORD count) {
        if (count > remaining) invalid("Truncated runner argument payload", payload_path);
        DWORD transferred = 0;
        if (!ReadFile(source.get(), destination, count, &transferred, nullptr))
            fail("ReadFile(runner arguments)", payload_path);
        if (transferred != count) throw ErrorException({"account_sandbox", "read_runner_arguments",
            "short_io", "ReadFile transferred fewer bytes than requested",
            {{{"api", "ReadFile"}, {"requested", count}, {"transferred", transferred}}}, {}});
        remaining -= count;
    };
    char magic[sizeof(runner_payload_magic)]{};
    read(magic, sizeof(magic));
    if (std::memcmp(magic, runner_payload_magic, sizeof(magic)) != 0)
        invalid("Invalid runner argument payload magic");
    std::uint32_t count = 0;
    read(&count, sizeof(count));
    if (count > max_runner_arguments)
        invalid("Invalid runner argument count");
    std::vector<std::wstring> args;
    args.reserve(count);
    for (std::uint32_t i = 0; i < count; ++i)
    {
        std::uint32_t length = 0;
        read(&length, sizeof(length));
        if (length > max_runner_payload_bytes / sizeof(wchar_t))
            invalid("Invalid runner argument length");
        std::wstring arg(length, L'\0');
        if (length)
            read(arg.data(), static_cast<DWORD>(length * sizeof(wchar_t)));
        if (arg.find(L'\0') != std::wstring::npos)
            invalid("Corrupt runner argument payload");
        args.push_back(std::move(arg));
    }
    if (remaining != 0)
        invalid("Runner argument payload has trailing data");
    return args;
}

runner_argument_file::runner_argument_file(const std::filesystem::path& workspace,
    const std::wstring& host, const std::wstring& sandbox, const std::vector<std::wstring>& args)
    : state_(std::make_unique<runner_argument_file_state>(workspace, host, sandbox, args)), path(state_->path) {}
runner_argument_file::~runner_argument_file() = default;
}
