#include <sandbox>
#include "filesystem_access.h"
#include "error_schema.h"
#include "link_fixture.h"
#include <chrono>
#include <fstream>
#include <iostream>
#include <stdexcept>
#ifdef _WIN32
#include "window/acl_object.h"
#include "window/acl_policy.h"
#include "window/identity.h"
#include "window/dacl.h"
#include "window/error.h"
#else
#include <sys/stat.h>
#endif

namespace
{
    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    void write(const std::filesystem::path& path)
    {
        errno = 0;
        std::ofstream stream(path, std::ios::binary);
        if (!stream) throw std::system_error(errno, std::generic_category(), path.string());
        stream << "fixture";
        stream.close();
        if (!stream) throw std::system_error(errno, std::generic_category(), path.string());
    }

    const sandbox::registered_permission& success(const sandbox::registry_result& result)
    {
        if (result.final_error) sandbox::detail::throw_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty()) sandbox::detail::throw_error(sandbox::Error(result.path_errors.front().error));
        require(result.registered.has_value(), "permission result count mismatch");
        return *result.registered;
    }

    void released(const sandbox::detail::release_result& result)
    {
        if (result.final_error) sandbox::detail::throw_error(sandbox::Error(*result.final_error));
        if (!result.path_errors.empty()) sandbox::detail::throw_error(sandbox::Error(result.path_errors.front().error));
    }

#ifdef _WIN32
    namespace windows = sandbox::detail::filesystem::windows;
    struct ace_value { BYTE flags; ACCESS_MASK mask; };

    std::vector<unsigned char> snapshot(const std::filesystem::path& path)
    {
        windows::acl_object object(path);
        object.inspect();
        object.read();
        const auto size = GetSecurityDescriptorLength(object.descriptor());
        const auto* begin = static_cast<const unsigned char*>(object.descriptor());
        std::vector<unsigned char> bytes(begin, begin + size);
        if (auto error = object.close()) sandbox::detail::throw_error(std::move(*error));
        return bytes;
    }

    void set_capability(const std::filesystem::path& path, PSID sid,
        const std::vector<ace_value>& entries, bool protect = false)
    {
        windows::acl_object object(path);
        object.inspect();
        object.read();
        auto base = windows::without_capability_sid(path, object.dacl(), sid);
        std::vector<unsigned char> bytes(base.size() + 4096);
        auto* acl = reinterpret_cast<PACL>(bytes.data());
        if (!InitializeAcl(acl, static_cast<DWORD>(bytes.size()), ACL_REVISION))
            windows::throw_win32("InitializeAcl", GetLastError(), path);
        if (!base.empty())
        {
            auto* previous = reinterpret_cast<PACL>(base.data());
            for (DWORD index = 0; index < previous->AceCount; ++index)
            {
                void* raw = nullptr;
                if (!GetAce(previous, index, &raw)) windows::throw_win32("GetAce", GetLastError(), path);
                if (!AddAce(acl, ACL_REVISION, MAXDWORD, raw, static_cast<ACE_HEADER*>(raw)->AceSize))
                    windows::throw_win32("AddAce", GetLastError(), path);
            }
        }
        for (const auto& entry : entries)
            if (!AddAccessAllowedAceEx(acl, ACL_REVISION, entry.flags, entry.mask, sid))
                windows::throw_win32("AddAccessAllowedAceEx", GetLastError(), path);
        if (protect && !SetSecurityDescriptorControl(object.descriptor(), SE_DACL_PROTECTED, SE_DACL_PROTECTED))
            windows::throw_win32("SetSecurityDescriptorControl", GetLastError(), path);
        windows::write_object_dacl(path, acl, object.descriptor());
        if (auto error = object.close()) sandbox::detail::throw_error(std::move(*error));
    }

    bool contains(const std::filesystem::path& path, PSID sid)
    {
        windows::acl_object object(path);
        object.inspect();
        object.read();
        bool found = false;
        PACL acl = object.dacl();
        if (acl)
            for (DWORD index = 0; index < acl->AceCount; ++index)
            {
                void* raw = nullptr;
                if (!GetAce(acl, index, &raw)) windows::throw_win32("GetAce", GetLastError(), path);
                const auto ace = windows::read_capability_ace(path, raw);
                found = found || (ace && EqualSid(ace->sid, sid));
            }
        if (auto error = object.close()) sandbox::detail::throw_error(std::move(*error));
        return found;
    }

    void windows_cases(const std::filesystem::path& root)
    {
        const auto tree = root / "tree";
        const auto child = tree / "nested" / "child.txt";
        auto identity = windows::derive_capability_identity(std::filesystem::canonical(tree),
            sandbox::permission::read_only);
        const sandbox::registry_request requests{tree, sandbox::permission::read_only};
        const auto first = sandbox::registry(requests, sandbox::registry_mode::reconcile);
        require(success(first).updated_objects == 4, "reconcile did not establish every missing ACL");
        require(contains(child, identity.sid()), "nested child did not receive the capability");
        const auto root_before = snapshot(root);
        const auto tree_before = snapshot(tree);
        const auto child_before = snapshot(child);
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 0,
            "exact tree was rewritten");
        require(snapshot(tree) == tree_before && snapshot(child) == child_before, "check altered ACL bytes");
        require(success(sandbox::registry(requests, sandbox::registry_mode::refresh)).updated_objects == 4,
            "refresh did not apply every ACL");

        // A protected descendant must be inspected independently of its root.
        set_capability(child, identity.sid(), {}, true);
        require(!contains(child, identity.sid()), "damaged protected descendant retained the SID");
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 1,
            "reconcile did not repair exactly the damaged descendant");

        const ACCESS_MASK mask = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        constexpr BYTE inherit = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
        set_capability(tree, identity.sid(), {{inherit | INHERIT_ONLY_ACE, mask}});
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 1,
            "inherit-only was incorrectly counted as access to the current root");

        // All three flags are valid when current-object rights are supplied separately.
        set_capability(tree, identity.sid(), {{0, mask}, {inherit | INHERIT_ONLY_ACE, mask}});
        const auto split_before = snapshot(tree);
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 0,
            "valid effective and inherit-only scopes were rejected");
        require(snapshot(tree) == split_before, "valid inherit-only ACE was changed");

        set_capability(tree, identity.sid(), {{inherit, mask | WRITE_OWNER}});
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 1,
            "over-granted capability was accepted");
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 0,
            "repaired capability did not become exact");

        const auto future = tree / "future.txt";
        write(future);
        require(contains(future, identity.sid()), "future child lost inherited permissions");
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 0,
            "valid future child required a rewrite");
        require(snapshot(root) == root_before, "registration modified an ancestor");

        auto modify = windows::derive_capability_identity(std::filesystem::canonical(tree),
            sandbox::permission::read_write);
        const sandbox::registry_request modify_requests{tree, sandbox::permission::read_write};
        require(success(sandbox::registry(modify_requests, sandbox::registry_mode::reconcile)).updated_objects == 5,
            "read-write identity was not established");
        require(contains(child, identity.sid()) && contains(child, modify.sid()), "independent capability was removed");
        require(success(sandbox::registry(modify_requests, sandbox::registry_mode::reconcile)).updated_objects == 0,
            "read-write policy did not become exact");
        released(sandbox::detail::filesystem::release_permissions(tree));
        require(!contains(child, identity.sid()) && !contains(child, modify.sid()), "direct release left a capability");
        released(sandbox::detail::filesystem::release_permissions(tree));
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 5,
            "reconcile could not re-establish a released tree");

        DWORD handles_before = 0, handles_after = 0;
        if (!GetProcessHandleCount(GetCurrentProcess(), &handles_before))
            windows::throw_win32("GetProcessHandleCount", GetLastError());
        for (int i = 0; i < 8; ++i)
            require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).updated_objects == 0,
                "repeated check rewrote permissions");
        if (!GetProcessHandleCount(GetCurrentProcess(), &handles_after))
            windows::throw_win32("GetProcessHandleCount", GetLastError());
        require(handles_after == handles_before, "native checks leaked handles");
    }
#else
    void linux_cases(const std::filesystem::path& root)
    {
        const auto tree = root / "tree";
        const auto child = tree / "nested" / "child.txt";
        struct stat before{}, after{};
        if (::stat(child.c_str(), &before) != 0) throw std::system_error(errno, std::generic_category(), child.string());
        const sandbox::registry_request requests{tree, sandbox::permission::read_only};
        const auto initial = sandbox::registry(requests, sandbox::registry_mode::reconcile);
        const auto identity = success(initial).capability_name;
        require(!identity.empty() && success(initial).updated_objects == 0, "Linux policy changed host ACLs");
        require(success(sandbox::registry(requests, sandbox::registry_mode::refresh)).capability_name == identity,
            "Linux mode changed deterministic identity");
        require(success(sandbox::registry(requests, sandbox::registry_mode::reconcile)).capability_name == identity,
            "Linux direct reconcile required a previous registration");
        released(sandbox::detail::filesystem::release_permissions(tree));
        if (::stat(child.c_str(), &after) != 0) throw std::system_error(errno, std::generic_category(), child.string());
        require(before.st_mode == after.st_mode && before.st_uid == after.st_uid && before.st_gid == after.st_gid,
            "Linux registration/release mutated host permissions");
    }
#endif

    void run(const std::filesystem::path& root)
    {
        const auto tree = root / "tree";
        std::filesystem::create_directories(tree / "nested");
        write(tree / "file.txt");
        write(tree / "nested" / "child.txt");
#ifdef _WIN32
        windows_cases(root);
#else
        linux_cases(root);
#endif
        const auto file = tree / "file.txt";
        for (const auto mode : {sandbox::registry_mode::refresh, sandbox::registry_mode::reconcile})
        {
            const auto result = sandbox::registry({file, sandbox::permission::read_only}, mode);
            require(!result.registered.has_value() && result.path_errors.size() == 1,
                "regular-file root was accepted");
            require(result.path_errors.front().path == file
                && result.path_errors.front().error.type == "unsupported_path", "file-root error changed");
        }
        const auto invalid = sandbox::registry({tree, sandbox::permission::read_only},
            static_cast<sandbox::registry_mode>(255));
        require(invalid.final_error && invalid.final_error->type == "invalid_argument", "invalid mode accepted");

        const auto missing = root / "missing";
        const auto result = sandbox::registry({missing, sandbox::permission::read_only},
            sandbox::registry_mode::reconcile);
        require(!result.registered.has_value() && result.path_errors.size() == 1
            && result.path_errors.front().path == missing, "missing path error lost");
        const auto encoded = sandbox::serialize_error(result.path_errors.front().error);
        require(encoded.value && encoded.value->size() == 6 && encoded.value->at("data").is_array()
            && encoded.value->at("causes").is_array(), "native error contract changed");

        const auto outside = root / "outside.txt";
        write(outside);
#ifdef _WIN32
        const auto hard_target_before = snapshot(outside);
#endif
        std::filesystem::create_hard_link(outside, tree / "linked.txt");
        for (const auto mode : {sandbox::registry_mode::refresh, sandbox::registry_mode::reconcile})
        {
            const auto links = sandbox::registry({tree, sandbox::permission::read_only}, mode);
            require(!links.registered.has_value() && links.path_errors.size() == 1, "hard link was accepted");
            const auto& error = links.path_errors.front();
            require(error.path == tree / "linked.txt" && error.error.type == "unsupported_path"
                && error.error.data.front().at("reason") == "hard_link", "hard-link rejection lost its path");
        }
        std::filesystem::remove(tree / "linked.txt");
#ifdef _WIN32
        require(snapshot(outside) == hard_target_before, "rejected hard link changed the target ACL");
#endif
        std::filesystem::remove(outside);

        const auto destination = root / "link-destination";
        std::filesystem::create_directories(destination / "nested");
        write(destination / "target.txt");
#ifdef _WIN32
        const auto target_before = snapshot(destination / "target.txt");
        const auto directory_before = snapshot(destination);
#endif
        sandbox_test::directory_link(destination, tree / "directory-link");
        sandbox_test::directory_link(destination, root / "root-link");
        const auto verify_link_error = [](const sandbox::registry_result& result,
            const std::filesystem::path& path)
        {
            require(!result.registered.has_value() && result.path_errors.size() == 1, "directory link was accepted");
            const auto& error = result.path_errors.front().error;
            require(error.type == "unsupported_path"
                && error.data.front().at("path") == sandbox::detail::error_path_text(path),
                "link rejection lost the encountered path");
        };
        for (const auto mode : {sandbox::registry_mode::refresh, sandbox::registry_mode::reconcile})
        {
            verify_link_error(sandbox::registry({root / "root-link", sandbox::permission::read_only}, mode),
                root / "root-link");
            verify_link_error(sandbox::registry({root / "root-link" / "nested", sandbox::permission::read_only}, mode),
                root / "root-link");
            verify_link_error(sandbox::registry({tree, sandbox::permission::read_only}, mode),
                tree / "directory-link");
        }
        const auto release_link = sandbox::detail::filesystem::release_permissions(root / "root-link");
        require(!release_link.final_error && release_link.path_errors.size() == 1
            && release_link.path_errors.front().error.type == "unsupported_path", "release followed a root link");
        std::filesystem::remove(root / "root-link");
        std::filesystem::remove(tree / "directory-link");
        for (const auto& target : {destination / "target.txt", root / "missing-target"})
        {
            const auto link = tree / "file-link";
            if (sandbox_test::file_link(target, link))
            {
                for (const auto mode : {sandbox::registry_mode::refresh, sandbox::registry_mode::reconcile})
                {
                    verify_link_error(sandbox::registry({tree, sandbox::permission::read_only}, mode), link);
                    verify_link_error(sandbox::registry({link, sandbox::permission::read_only}, mode), link);
                }
                std::filesystem::remove(link);
            }
            else std::cout << "symbolic-file fixture unavailable: native ERROR_PRIVILEGE_NOT_HELD\n";
        }
#ifdef _WIN32
        require(snapshot(destination) == directory_before && snapshot(destination / "target.txt") == target_before,
            "rejected symbolic link or junction changed target ACLs");
#endif
        for (const auto& entry : std::filesystem::recursive_directory_iterator(root))
            require(entry.path().extension() != ".state" && entry.path().extension() != ".lock"
                && entry.path().extension() != ".tmp", "sandbox created a persistence artifact");
        released(sandbox::detail::filesystem::release_permissions(tree));
    }
}

int main()
{
    const auto root = std::filesystem::current_path()
        / ("sandbox-native-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    std::optional<sandbox::Error> failure;
    try { run(root); }
    catch (...) { failure = sandbox::detail::capture_exception("registry_test", std::current_exception()); }
    std::error_code code;
    std::filesystem::remove_all(root, code);
    if (code)
    {
        auto cleanup = sandbox::detail::make_system_error("remove_fixture", code, root);
        if (failure) failure->causes.push_back(std::move(cleanup)); else failure = std::move(cleanup);
    }
    if (failure) { std::cerr << nlohmann::json(*failure).dump() << '\n'; return 1; }
    std::cout << "native sandbox registry tests passed\n";
}

