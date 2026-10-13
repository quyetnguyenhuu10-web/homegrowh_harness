#include <file_lock>

#include <cerrno>
#include <iostream>
#include <memory>
#include <string>

#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#endif

namespace
{
    using Json = nlohmann::json;

    Json success(Json value = true)
    {
        return {{"value", std::move(value)}, {"error", nullptr}};
    }

    Json failure(const file_lock::Error& error)
    {
        return {{"value", nullptr}, {"error", error}};
    }

    file_lock::Error validation(const std::string& operation, const std::string& message)
    {
        return {"file_lock", operation, "protocol_error", message, {}, {}};
    }

    Json execute(const Json& request, std::unique_ptr<file_lock::LockedFile>& file, bool& stop)
    {
        if (!request.is_object() || !request.contains("operation") || !request["operation"].is_string())
            return failure(validation("command", "Expected JSON object with string operation"));
        const auto operation = request["operation"].get<std::string>();
        if (operation == "open")
        {
            if (file) return failure({"file_lock", "open", "state_error", "File is already open", {}, {}});
            if (!request.contains("path") || !request["path"].is_string())
                return failure(validation("open", "open requires string path"));
            auto opened = file_lock::LockedFile::open(request["path"].get<std::string>());
            if (!opened) return failure(*opened.error);
            file = std::move(*opened.value);
            return success();
        }
        if (operation != "read" && operation != "write" && operation != "restore"
            && operation != "commit" && operation != "close")
            return failure(validation("command", "Unsupported operation"));
        if (!file) return failure({"file_lock", operation, "state_error", "File is not open", {}, {}});
        if (operation == "read")
        {
            auto result = file->read();
            return result ? success(*result.value) : failure(*result.error);
        }
        if (operation == "write")
        {
            if (!request.contains("text") || !request["text"].is_string())
                return failure(validation("write", "write requires string text"));
            auto result = file->write(request["text"].get_ref<const std::string&>());
            return result ? success() : failure(*result.error);
        }
        if (operation == "restore")
        {
            auto result = file->restore();
            return result ? success() : failure(*result.error);
        }
        if (operation == "commit")
        {
            auto result = file->commit();
            return result ? success() : failure(*result.error);
        }
        auto result = file->close();
        if (result)
        {
            file.reset();
            stop = true;
        }
        return result ? success() : failure(*result.error);
    }

    bool reply(const Json& packet)
    {
        std::cout << packet.dump() << '\n' << std::flush;
        return static_cast<bool>(std::cout);
    }
}

int main()
{
#if defined(_WIN32)
    (void)_setmode(_fileno(stdin), _O_BINARY);
    (void)_setmode(_fileno(stdout), _O_BINARY);
#endif
    std::unique_ptr<file_lock::LockedFile> file;
    std::string line;
    bool stop = false;
    try
    {
        while (std::getline(std::cin, line))
        {
            try
            {
                const Json request = Json::parse(line);
                if (!reply(execute(request, file, stop))) return 1;
            }
            catch (const std::exception& ex)
            {
                const file_lock::Error error{"file_lock", "command", "protocol_error", ex.what(),
                    {{{"exception_type", "json_or_runtime"}}}, {}};
                if (!reply(failure(error))) return 1;
            }
            if (stop) break;
        }
        if (!std::cin.eof() && std::cin.fail())
        {
            const file_lock::Error error{"file_lock", "read_input", "io_error", "stdin read failed",
                {{{"rdstate", static_cast<int>(std::cin.rdstate())}, {"errno", errno}}}, {}};
            reply(failure(error));
            return 1;
        }
        // EOF is an ordinary scope exit. Explicit close surfaces restore
        // failure as HHError before the noexcept destructor's last attempt.
        if (file)
        {
            auto closed = file->close();
            if (!closed)
            {
                reply(failure(*closed.error));
                return 1;
            }
            file.reset();
        }
        return 0;
    }
    catch (const std::exception& ex)
    {
        const file_lock::Error error{"file_lock", "runtime", "exception", ex.what(), {}, {}};
        reply(failure(error));
        return 1;
    }
}
