#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "network.h"

#include <cerrno>
#include <cstddef>

#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>

namespace sandbox::detail::process::linux
{
    namespace
    {
#if defined(__x86_64__)
        constexpr std::uint32_t native_audit_arch = AUDIT_ARCH_X86_64;
#elif defined(__aarch64__)
        constexpr std::uint32_t native_audit_arch = AUDIT_ARCH_AARCH64;
#else
        constexpr std::uint32_t native_audit_arch = 0;
#endif

#ifndef SECCOMP_RET_KILL_PROCESS
#define SECCOMP_RET_KILL_PROCESS SECCOMP_RET_KILL
#endif

        constexpr std::uint32_t denied_result =
            SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA);
    }

    network_error apply_network_policy(network_access access) noexcept
    {
        if (access == network_access::internet_client)
            return {};
        if (access != network_access::none)
            return {EINVAL, network_error_stage::install_filter};

        if (native_audit_arch == 0)
            return {0, network_error_stage::unsupported_architecture};

#if !defined(__NR_socket)
        return {0, network_error_stage::unsupported_architecture};
#else
        sock_filter filter[] = {
            BPF_STMT(
                BPF_LD | BPF_W | BPF_ABS,
                static_cast<unsigned int>(offsetof(seccomp_data, arch))),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, native_audit_arch, 1, 0),
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),

            BPF_STMT(
                BPF_LD | BPF_W | BPF_ABS,
                static_cast<unsigned int>(offsetof(seccomp_data, nr))),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 1, 0),
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),

            BPF_STMT(
                BPF_LD | BPF_W | BPF_ABS,
                static_cast<unsigned int>(offsetof(seccomp_data, args[0]))),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 0, 1),
            BPF_STMT(BPF_RET | BPF_K, denied_result),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 0, 1),
            BPF_STMT(BPF_RET | BPF_K, denied_result),
#ifdef AF_PACKET
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_PACKET, 0, 1),
            BPF_STMT(BPF_RET | BPF_K, denied_result),
#endif
#ifdef AF_VSOCK
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_VSOCK, 0, 1),
            BPF_STMT(BPF_RET | BPF_K, denied_result),
#endif
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        };
        sock_fprog program{
            static_cast<unsigned short>(sizeof(filter) / sizeof(filter[0])),
            filter,
        };

        if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0)
            return {errno, network_error_stage::set_no_new_privileges};
        if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) != 0)
            return {errno, network_error_stage::install_filter};
        return {};
#endif
    }
}