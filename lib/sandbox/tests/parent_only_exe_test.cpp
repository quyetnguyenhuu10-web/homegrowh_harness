#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Aclapi.h>
#include <sandbox>
#include "access/registry.h"
#include "access/permission_resource.h"
#include "windows/access/identity.h"

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

// V1 AppContainer fixture: existing exe, folder-only ACE vs inherited ACE.
// The fake binding is test-only: it supplies the same capability to process()
// without invoking registry() (which would recursively update the file).
// Never call this test against a real runtime directory or repository.
namespace
{
    void check(bool yes, const char* why)
    {
        if (!yes) throw std::runtime_error(why);
    }
    struct local_memory
    {
        void* p = nullptr;
        ~local_memory() { if (p) LocalFree(p); }
    };
    struct fixture
    {
        std::filesystem::path root;
        ~fixture()
        {
            const auto dir = root.filename().wstring();
            if (!dir.starts_with(L"hh_v1_parent_exe_") ||
                root.parent_path() != std::filesystem::temp_directory_path())
                return;
            std::error_code ignored;
            std::filesystem::remove_all(root, ignored);
        }
    };
    std::filesystem::path self_exe()
    {
        wchar_t path[32768]{};
        const DWORD size = GetModuleFileNameW(nullptr, path, 32768);
        check(size != 0 && size < 32768, "GetModuleFileNameW failed");
        return std::filesystem::path(path);
    }
    void isolate_new_directory(const std::filesystem::path& directory)
    {
        HANDLE token=nullptr;
        check(OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&token),"token open failed");
        DWORD size=0;
        GetTokenInformation(token,TokenUser,nullptr,0,&size);
        std::vector<BYTE> buffer(size);
        const BOOL ok=GetTokenInformation(token,TokenUser,buffer.data(),size,&size);
        CloseHandle(token);
        check(ok,"token user failed");
        auto sid=reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid;
        EXPLICIT_ACCESSW ace{};
        ace.grfAccessPermissions=FILE_ALL_ACCESS;
        ace.grfAccessMode=GRANT_ACCESS;
        ace.grfInheritance=SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        ace.Trustee.TrusteeForm=TRUSTEE_IS_SID;
        ace.Trustee.ptstrName=static_cast<LPWSTR>(sid);
        PACL acl=nullptr;
        check(SetEntriesInAclW(1,&ace,nullptr,&acl)==ERROR_SUCCESS,"build isolated ACL failed");
        local_memory guard{acl};
        check(SetNamedSecurityInfoW(const_cast<LPWSTR>(directory.c_str()),
            SE_FILE_OBJECT,DACL_SECURITY_INFORMATION|PROTECTED_DACL_SECURITY_INFORMATION,
            nullptr,nullptr,acl,nullptr)==ERROR_SUCCESS,"protect new directory failed");
    }
    using identity_type = sandbox::detail::filesystem::windows::capability_identity;
    identity_type capability(const std::filesystem::path& path)
    {
        auto id = sandbox::detail::filesystem::windows::derive_capability_identity(
            path, sandbox::filesystem_access::read_only);
        if (id.error) throw std::runtime_error("derive_capability_identity failed");
        return std::move(*id.value);
    }
    std::vector<BYTE> file_acl(const std::filesystem::path& path)
    {
        DWORD length=0;
        GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, nullptr, 0, &length);
        check(GetLastError() == ERROR_INSUFFICIENT_BUFFER && length != 0,
              "GetFileSecurityW length failed");
        std::vector<BYTE> bytes(length);
        if (!GetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION,
            bytes.data(), length, &length))
            throw std::runtime_error("GetFileSecurityW failed");
        return bytes;
    }
    bool has_sid(const std::filesystem::path& path, PSID sid)
    {
        auto sd=file_acl(path);
        BOOL present=FALSE, defaulted=FALSE;
        PACL acl=nullptr;
        check(GetSecurityDescriptorDacl(sd.data(), &present, &acl, &defaulted),
              "GetSecurityDescriptorDacl failed");
        if (!present || !acl) return false;
        for (DWORD i=0; i<acl->AceCount; ++i)
        {
            void* raw=nullptr;
            check(GetAce(acl,i,&raw), "GetAce failed");
            const auto* header=static_cast<ACE_HEADER*>(raw);
            if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
            const auto* ace=static_cast<ACCESS_ALLOWED_ACE*>(raw);
            if (EqualSid(reinterpret_cast<PSID>(
                    const_cast<DWORD*>(&ace->SidStart)),sid))
                return true;
        }
        return false;
    }
    void grant_parent(const std::filesystem::path& path, PSID sid, bool inherit)
    {
        PACL old_acl=nullptr;
        PSECURITY_DESCRIPTOR raw=nullptr;
        DWORD err=GetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, &old_acl, nullptr, &raw);
        if (err) throw std::runtime_error("GetNamedSecurityInfoW error="+std::to_string(err));
        local_memory old_sd{raw};

        EXPLICIT_ACCESSW access{};
        access.grfAccessPermissions=FILE_GENERIC_READ|FILE_GENERIC_EXECUTE;
        access.grfAccessMode=GRANT_ACCESS;
        access.grfInheritance=inherit ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
        access.Trustee.TrusteeForm=TRUSTEE_IS_SID;
        access.Trustee.TrusteeType=TRUSTEE_IS_UNKNOWN;
        access.Trustee.ptstrName=static_cast<LPWSTR>(sid);
        PACL changed=nullptr;
        err=SetEntriesInAclW(1,&access,old_acl,&changed);
        if (err) throw std::runtime_error("SetEntriesInAclW error="+std::to_string(err));
        local_memory changed_guard{changed};
        // Windows auto-propagates inheritable ACEs to children; non-inheriting
        // flags should leave the pre-existing exe ACL unchanged.
        err=SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,nullptr,nullptr,changed,nullptr);
        if (err) throw std::runtime_error("SetNamedSecurityInfoW error="+std::to_string(err));
    }
    struct observation
    {
        bool started=false;
        bool passed=false;
        DWORD code=0;
        bool child_sid=false;
        bool read_exe=false;
        bool read_payload=false;
        bool list_directory=false;
        bool wrote_file=false;
    };
    struct open_result
    {
        bool opened=false;
        DWORD error=ERROR_SUCCESS;
    };
    open_result try_read(const std::filesystem::path& path)
    {
        const HANDLE file=CreateFileW(path.c_str(),GENERIC_READ,
            FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,nullptr,
            OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,nullptr);
        if (file==INVALID_HANDLE_VALUE) return {false,GetLastError()};
        CloseHandle(file);
        return {true,ERROR_SUCCESS};
    }
    nlohmann::json probe_access_as_child()
    {
        const auto executable=self_exe();
        const auto runtime=executable.parent_path();
        const auto exe=try_read(executable);
        const auto payload=try_read(runtime/L"existing_payload.txt");
        WIN32_FIND_DATAW item{};
        const HANDLE find=FindFirstFileW((runtime/L"*").c_str(),&item);
        const bool list=find!=INVALID_HANDLE_VALUE;
        const DWORD list_error=list?ERROR_SUCCESS:GetLastError();
        if (list) FindClose(find);
        const HANDLE written=CreateFileW((runtime/L"attempt_write.txt").c_str(),
            GENERIC_WRITE,FILE_SHARE_READ,nullptr,CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,nullptr);
        const bool write=written!=INVALID_HANDLE_VALUE;
        const DWORD write_error=write?ERROR_SUCCESS:GetLastError();
        if (write)
        {
            CloseHandle(written);
            DeleteFileW((runtime/L"attempt_write.txt").c_str());
        }
        return nlohmann::json{
            {"exe_opened",exe.opened},{"exe_error",exe.error},
            {"payload_opened",payload.opened},{"payload_error",payload.error},
            {"list_directory",list},{"list_error",list_error},
            {"write_new_file",write},{"write_error",write_error}
        };
    }
    observation trial(const std::filesystem::path& root, int mode)
    {
        const bool inherit=mode==2;
        const char* tag=mode==0?"NO_GRANT":(inherit?"INHERIT":"PARENT_ONLY");
        const auto runtime=root / (mode==0?L"no_grant":(inherit?L"inherited":L"parent_only"));
        std::filesystem::create_directory(runtime);
        isolate_new_directory(runtime);
        const auto exe=runtime/L"existing.exe";
        std::filesystem::copy_file(self_exe(),exe);
        const auto payload=runtime/L"existing_payload.txt";
        { std::ofstream data(payload,std::ios::binary); data << "PREEXISTING_TEST_CONTENT"; }
        check(std::filesystem::is_regular_file(payload),"Fixture payload missing");
        auto identity=capability(runtime);
        check(!has_sid(exe,identity.sid()), "Fresh EXE already had test capability SID");
        check(!has_sid(payload,identity.sid()), "Fresh payload already had test capability SID");
        const auto before=file_acl(exe);
        const auto data_before=file_acl(payload);
        if (mode!=0) grant_parent(runtime,identity.sid(),inherit);
        check(has_sid(runtime,identity.sid())==(mode!=0), "Unexpected parent capability");
        const auto after=file_acl(exe);
        const bool changed=before!=after;
        const bool child_sid=has_sid(exe,identity.sid());
        const bool payload_sid=has_sid(payload,identity.sid());
        const bool payload_acl_changed=data_before!=file_acl(payload);
        std::cout<<tag
            << "_FILE_ACL_CHANGED="<<changed<<'\n'
            <<tag
            << "_FILE_HAS_CAPABILITY="<<child_sid<<'\n'
            <<tag << "_PAYLOAD_ACL_CHANGED="<<payload_acl_changed<<'\n'
            <<tag << "_PAYLOAD_HAS_CAPABILITY="<<payload_sid<<'\n';
        if (mode!=2)
            check(!child_sid,
                "Parent-only ACE unexpectedly granted the child EXE");
        else
            check(child_sid,
                "Inheritable ACE was not applied to existing EXE");
        check(payload_sid==(mode==2),"Unexpected capability on existing payload");

        auto resource=std::make_shared<sandbox::detail::permission_resource>();
        resource->path=runtime;
        resource->sid=identity.sid_string;
        sandbox::registry_result fabricated;
        fabricated.registered=sandbox::registered_permission{
            runtime,sandbox::filesystem_access::read_only,
            identity.name,identity.sid_string,0,
            resource,runtime};
        sandbox::process_request req;
        req.executable=exe;
        req.working_directory=runtime;
        req.runtime_config={runtime,sandbox::filesystem_access::read_only};
        check(!req.runtime_config.use(fabricated).error,
            "Could not bind capability test fixture");
        req.timeout=std::chrono::seconds(7);
        // Command-line arguments are intentionally absent; the copied test
        // exe recognizes its location and prints an unambiguous child marker.
        auto result=sandbox::process(req);
        observation o{};
        o.started=req.results.state.started;
        o.code=static_cast<DWORD>(req.results.state.exit_code);
        o.child_sid=child_sid;
        o.passed=o.started && !req.results.state.final_error &&
            req.results.state.exit_code==0 &&
            req.results.stdout_text.find("V1_EXE_EXECUTED")!=std::string::npos;
        if (o.passed)
        {
            const auto position=req.results.stdout_text.find('{');
            check(position!=std::string::npos,"Child did not report filesystem results");
            const auto status=nlohmann::json::parse(req.results.stdout_text.substr(position));
            o.read_exe=status.at("exe_opened").get<bool>();
            o.read_payload=status.at("payload_opened").get<bool>();
            o.list_directory=status.at("list_directory").get<bool>();
            o.wrote_file=status.at("write_new_file").get<bool>();
            std::cout<<tag<<"_CHILD_READ_EXE="<<o.read_exe
                <<" ERROR="<<status.at("exe_error")<<'\n'
                <<tag<<"_CHILD_READ_PAYLOAD="<<o.read_payload
                <<" ERROR="<<status.at("payload_error")<<'\n'
                <<tag<<"_CHILD_LIST_DIRECTORY="<<o.list_directory
                <<" ERROR="<<status.at("list_error")<<'\n'
                <<tag<<"_CHILD_WRITE_NEW_FILE="<<o.wrote_file
                <<" ERROR="<<status.at("write_error")<<'\n';
        }
        std::cout<<tag
            << "_PROCESS_STARTED="<<o.started
            << " EXECUTED="<<o.passed
            << " EXIT="<<req.results.state.exit_code
            << " STDOUT="<<req.results.stdout_text
            << " STDERR="<<req.results.stderr_text<<'\n';
        if (result.error)
            std::cout<<"LAUNCH_ERROR="<<nlohmann::json(*result.error).dump()<<'\n';
        if (req.results.state.final_error)
            std::cout<<"STATE_ERROR="
                <<nlohmann::json(*req.results.state.final_error).dump()<<'\n';
        return o;
    }
}

int wmain(int argc, wchar_t** argv)
{
    try
    {
        // Child must actually run under AppContainer, not merely be launchable
        // by the host. This binary is copied BEFORE either ACL grant.
        const auto executable=self_exe();
        if (executable.filename()==L"existing.exe")
        {
            HANDLE token=nullptr;
            if (!OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&token)) return 31;
            DWORD is_appcontainer=0,bytes=0;
            const BOOL ok=GetTokenInformation(token,TokenIsAppContainer,
                &is_appcontainer,sizeof(is_appcontainer),&bytes);
            CloseHandle(token);
            if (!ok || !is_appcontainer) return 32;
            std::cout<<"V1_EXE_EXECUTED "<<probe_access_as_child().dump();
            return 0;
        }
        fixture root;
        if (argc==2)
        {
            root.root=std::filesystem::canonical(argv[1]);
            check(root.root.filename().wstring().starts_with(L"hh_v1_fresh_repo_"),
                "Must use a fresh dedicated test repo");
            check(std::filesystem::is_directory(root.root/L".git"),
                "Test repo must be git initialized");
            check(!std::filesystem::exists(root.root/L"no_grant") &&
                !std::filesystem::exists(root.root/L"parent_only") &&
                !std::filesystem::exists(root.root/L"inherited"),
                "Refusing to reuse an existing grant test");
            std::cout<<"FRESH_TEST_REPO="<<root.root.string()<<'\n';
        }
        else
        {
            check(argc==1,"Unexpected test arguments");
            root.root=std::filesystem::temp_directory_path()/
                (L"hh_v1_parent_exe_"+std::to_wstring(GetCurrentProcessId())+
                    L"_"+std::to_wstring(GetTickCount64()));
            check(std::filesystem::create_directory(root.root),"Fixture already exists");
        }
        const auto ungranted=trial(root.root,0);
        const auto parent_only=trial(root.root,1);
        const auto inherited=trial(root.root,2);
        std::cout<<"V1_UNGRANTED_OUTCOME="<<(ungranted.passed?"CAN_EXECUTE":"CANNOT_EXECUTE")<<'\n';
        std::cout<<"V1_PARENT_ONLY_OUTCOME="
            <<(parent_only.passed?"CAN_EXECUTE":"CANNOT_EXECUTE")<<'\n';
        std::cout<<"V1_INHERITED_OUTCOME="
            <<(inherited.passed?"CAN_EXECUTE":"CANNOT_EXECUTE")<<'\n';
        check(ungranted.passed && parent_only.passed && inherited.passed,
            "One or more AppContainer child processes did not execute");
        // Real access checks, performed from inside the AppContainer process:
        // no-grant and parent-only must not read pre-existing child files.
        check(!ungranted.read_exe && !ungranted.read_payload,
            "SECURITY FAILURE: baseline could open ungranted existing files");
        check(!parent_only.read_exe && !parent_only.read_payload,
            "SECURITY FAILURE: parent-only ACE opened ungranted child files");
        check(inherited.read_exe && inherited.read_payload,
            "Inherited grant did not allow existing child file opens");
        check(!ungranted.wrote_file && !parent_only.wrote_file && !inherited.wrote_file,
            "Read-only runtime unexpectedly allowed a file write");
        if (!inherited.passed)
            throw std::runtime_error("Control run with inherited EXE ACE failed");
        return 0; // Parent-only outcome is a measured answer, not a test failure.
    }
    catch (const std::exception& e)
    {
        std::cerr<<"V1_PARENT_EXE_TEST_FAILED: "<<e.what()<<'\n';
        return 1;
    }
}
