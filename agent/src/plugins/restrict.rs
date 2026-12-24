//! Additional process restrictions for signed v1.1 plugins. These rules
//! complement review of a plugin's data sources and network destinations.
//! They do not confine reads to an allowlist of paths.
use libc::*;
use std::io;

#[cfg(target_arch = "aarch64")]
const NATIVE_ARCH: u32 = 0xc00000b7; // AUDIT_ARCH_AARCH64
#[cfg(target_arch = "x86_64")]
const NATIVE_ARCH: u32 = 0xc000003e; // AUDIT_ARCH_X86_64

fn op(code: u32, k: u32) -> sock_filter {
    sock_filter {
        code: code as u16,
        jt: 0,
        jf: 0,
        k,
    }
}
fn skip_unless(nr: c_long, count: u8) -> sock_filter {
    sock_filter {
        jf: count,
        ..op(BPF_JMP | BPF_JEQ | BPF_K, nr as u32)
    }
}
fn deny() -> sock_filter {
    op(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM as u32)
}

pub(super) enum Network {
    None,
    Https,
    Icmp,
}

// Both supported architectures use little-endian arguments. The kernel
// consumes the socket domain, type and protocol as 32-bit ints.
fn socket_rules(network: Network) -> Vec<sock_filter> {
    let (domains, kinds, protocols): (&[c_int], &[c_int], &[c_int]) = match network {
        Network::None => return vec![deny()],
        // HTTPS needs TCP and its resolver may use UDP. Neither may open
        // raw sockets or piggyback on the separate ping permission.
        Network::Https => (
            &[AF_INET, AF_INET6],
            &[SOCK_STREAM, SOCK_DGRAM],
            &[0, IPPROTO_TCP, IPPROTO_UDP],
        ),
        Network::Icmp => (&[AF_INET], &[SOCK_DGRAM], &[IPPROTO_ICMP]),
    };
    let mut rules = Vec::new();
    for (index, allowed) in [domains, kinds, protocols].into_iter().enumerate() {
        rules.push(op(
            BPF_LD | BPF_W | BPF_ABS,
            (std::mem::offset_of!(seccomp_data, args) + index * 8) as u32,
        ));
        if index == 1 {
            rules.push(op(
                BPF_ALU | BPF_AND | BPF_K,
                !(SOCK_CLOEXEC | SOCK_NONBLOCK) as u32,
            ));
        }
        for (i, &value) in allowed.iter().enumerate() {
            // Skip all remaining alternatives and the EPERM return on match.
            rules.push(sock_filter {
                jt: (allowed.len() - i) as u8,
                ..op(BPF_JMP | BPF_JEQ | BPF_K, value as u32)
            });
        }
        rules.push(deny());
    }
    rules.push(op(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
    rules
}

// Only the reviewed musl pthread worker shares all these resources with
// its caller. Neither creating a process nor passing an opaque clone3
// argument block is necessary. Both supported ABIs pass flags in arg 0.
fn worker_rules() -> [sock_filter; 7] {
    let flags = CLONE_VM
        | CLONE_FS
        | CLONE_FILES
        | CLONE_SIGHAND
        | CLONE_THREAD
        | CLONE_SYSVSEM
        | CLONE_SETTLS
        | CLONE_PARENT_SETTID
        | CLONE_CHILD_CLEARTID
        | CLONE_DETACHED;
    let arg = std::mem::offset_of!(seccomp_data, args) as u32;
    let load = BPF_LD | BPF_W | BPF_ABS;
    let require = |n| sock_filter {
        jt: 1,
        ..op(BPF_JMP | BPF_JEQ | BPF_K, n)
    };
    [
        op(load, arg + 4),
        require(0),
        deny(),
        op(load, arg),
        require(flags as u32),
        deny(),
        op(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    ]
}

pub(super) struct Filter(Vec<sock_filter>);
impl Filter {
    #[cfg(test)]
    pub(super) fn block_socket_for_test() -> Self {
        // Leave the test runner's normal fork/exec and process groups alone.
        Self(vec![
            op(
                BPF_LD | BPF_W | BPF_ABS,
                std::mem::offset_of!(seccomp_data, nr) as u32,
            ),
            skip_unless(SYS_socket, 1),
            deny(),
            op(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        ])
    }

    // Assemble outside pre_exec so the child never allocates after fork.
    pub(super) fn new(network: Network) -> Self {
        Self::build(network, None)
    }

    pub(super) fn benchmark(allow_network: bool, cpu_threads: u64) -> Self {
        // network.bulk does not grant ordinary socket access by itself.
        // Only a confirmed, selected network item needs DNS and HTTPS.
        Self::build(
            if allow_network {
                Network::Https
            } else {
                Network::None
            },
            Some(cpu_threads),
        )
    }

    fn build(network: Network, benchmark: Option<u64>) -> Self {
        let load = BPF_LD | BPF_W | BPF_ABS;
        let mut rules = vec![
            op(load, std::mem::offset_of!(seccomp_data, arch) as u32),
            sock_filter {
                jt: 1,
                ..op(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH)
            },
            deny(),
            op(load, std::mem::offset_of!(seccomp_data, nr) as u32),
            // x32 uses the x86_64 audit architecture with a syscall flag.
            sock_filter {
                jf: 1,
                ..op(BPF_JMP | BPF_JSET | BPF_K, 0x40000000)
            },
            deny(),
        ];
        if let Some(threads) = benchmark {
            if threads > 1 {
                let workers = worker_rules();
                rules.push(skip_unless(SYS_clone, workers.len() as u8));
                rules.extend(workers);
            } else {
                rules.extend([skip_unless(SYS_clone, 1), deny()]);
            }
            // Never enter other namespaces, fork or preallocate storage.
            for syscall in [
                SYS_unshare,
                SYS_setns,
                SYS_clone3,
                SYS_fallocate,
                SYS_memfd_create,
                #[cfg(target_arch = "x86_64")]
                SYS_fork,
                #[cfg(target_arch = "x86_64")]
                SYS_vfork,
            ] {
                rules.extend([skip_unless(syscall, 1), deny()]);
            }
        }
        for syscall in [
            SYS_setsid,
            SYS_setpgid,
            SYS_ptrace,
            SYS_process_vm_writev,
            SYS_pidfd_getfd,
            SYS_io_uring_setup,
            SYS_socketpair,
            SYS_listen,
            SYS_accept,
            SYS_accept4,
            SYS_openat2,
            SYS_unlinkat,
            SYS_linkat,
            SYS_symlinkat,
            SYS_mkdirat,
            SYS_renameat,
            SYS_renameat2,
            SYS_mknodat,
            SYS_truncate,
            SYS_ftruncate,
            SYS_fchmodat,
            SYS_fchmod,
            SYS_fchown,
            SYS_fchownat,
            #[cfg(target_arch = "x86_64")]
            SYS_creat,
            #[cfg(target_arch = "x86_64")]
            SYS_unlink,
            #[cfg(target_arch = "x86_64")]
            SYS_link,
            #[cfg(target_arch = "x86_64")]
            SYS_symlink,
            #[cfg(target_arch = "x86_64")]
            SYS_rename,
            #[cfg(target_arch = "x86_64")]
            SYS_mkdir,
            #[cfg(target_arch = "x86_64")]
            SYS_rmdir,
            #[cfg(target_arch = "x86_64")]
            SYS_chmod,
            #[cfg(target_arch = "x86_64")]
            SYS_chown,
        ] {
            rules.extend([skip_unless(syscall, 1), deny()]);
        }
        let sockets = socket_rules(network);
        rules.push(skip_unless(SYS_socket, sockets.len() as u8));
        rules.extend(sockets);
        // Both supported architectures use little-endian, 64-bit arguments.
        for (syscall, index) in [
            (SYS_openat, 2),
            #[cfg(target_arch = "x86_64")]
            (SYS_open, 1),
        ] {
            let flags = (O_WRONLY | O_RDWR | O_TRUNC | O_APPEND | O_CREAT) as u32;
            rules.extend([
                skip_unless(syscall, 4),
                op(
                    load,
                    std::mem::offset_of!(seccomp_data, args) as u32 + index * 8,
                ),
                sock_filter {
                    jf: 1,
                    ..op(BPF_JMP | BPF_JSET | BPF_K, flags)
                },
                deny(),
                op(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
            ]);
        }
        rules.push(op(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
        Self(rules)
    }
    pub(super) fn apply(&mut self) -> io::Result<()> {
        let program = sock_fprog {
            len: self.0.len() as u16,
            filter: self.0.as_mut_ptr(),
        };
        // The kernel copies and validates the filter during this call.
        if unsafe { prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn open_socket(domain: c_int, kind: c_int, protocol: c_int) -> Result<(), c_int> {
        let fd = unsafe { socket(domain, kind, protocol) };
        if fd == -1 {
            return Err(io::Error::last_os_error().raw_os_error().unwrap());
        }
        assert_eq!(unsafe { close(fd) }, 0);
        Ok(())
    }

    #[test]
    fn icmp_only_allows_ipv4_ping_sockets() {
        std::thread::spawn(|| {
            // Linux ping_group_range may deny ping independently of seccomp.
            let baseline = open_socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP);
            assert_eq!(unsafe { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) }, 0);
            Filter::new(Network::Icmp).apply().unwrap();
            for flags in [0, SOCK_CLOEXEC, SOCK_NONBLOCK, SOCK_CLOEXEC | SOCK_NONBLOCK] {
                assert_eq!(
                    open_socket(AF_INET, SOCK_DGRAM | flags, IPPROTO_ICMP),
                    baseline
                );
            }
            for (domain, kind, protocol) in [
                (AF_INET, SOCK_DGRAM, 0),
                (AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, IPPROTO_UDP),
                (AF_INET, SOCK_STREAM, IPPROTO_TCP),
                (AF_INET, SOCK_RAW | SOCK_NONBLOCK, IPPROTO_ICMP),
                (AF_INET6, SOCK_DGRAM, IPPROTO_ICMPV6),
                (AF_UNIX, SOCK_STREAM, 0),
            ] {
                assert_eq!(open_socket(domain, kind, protocol), Err(EPERM));
            }
        })
        .join()
        .unwrap();
    }

    #[test]
    fn https_allows_tcp_and_dns_but_not_ping_or_raw_sockets() {
        std::thread::spawn(|| {
            assert_eq!(unsafe { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) }, 0);
            Filter::new(Network::Https).apply().unwrap();
            open_socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, IPPROTO_TCP).unwrap();
            open_socket(AF_INET, SOCK_DGRAM, 0).unwrap();
            open_socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP).unwrap();
            assert_eq!(open_socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP), Err(EPERM));
            assert_eq!(open_socket(AF_INET, SOCK_RAW, IPPROTO_TCP), Err(EPERM));
        })
        .join()
        .unwrap();
    }

    #[test]
    fn benchmark_network_retains_single_thread_and_file_restrictions() {
        std::thread::spawn(|| {
            assert_eq!(unsafe { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) }, 0);
            Filter::benchmark(true, 1).apply().unwrap();
            open_socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, IPPROTO_TCP).unwrap();
            open_socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP).unwrap();
            assert_eq!(open_socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP), Err(EPERM));
            assert_eq!(open_socket(AF_INET, SOCK_RAW, IPPROTO_TCP), Err(EPERM));
            assert_eq!(open_socket(AF_UNIX, SOCK_STREAM, 0), Err(EPERM));
            assert!(std::thread::Builder::new().spawn(|| {}).is_err());
            assert_eq!(
                std::fs::OpenOptions::new()
                    .write(true)
                    .open("/dev/null")
                    .unwrap_err()
                    .raw_os_error(),
                Some(EPERM)
            );
        })
        .join()
        .unwrap();
    }

    #[test]
    fn readonly_process_cannot_open_network_or_write() {
        // PR_SET_SECCOMP without TSYNC only affects this short-lived thread.
        std::thread::spawn(|| {
            assert_eq!(unsafe { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) }, 0);
            Filter::new(Network::None).apply().unwrap();
            assert!(std::fs::File::open("/proc/loadavg").is_ok());
            assert_eq!(unsafe { socket(AF_INET, SOCK_STREAM, 0) }, -1);
            assert_eq!(io::Error::last_os_error().raw_os_error(), Some(EPERM));
            assert_eq!(open_socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP), Err(EPERM));
            assert_eq!(open_socket(AF_INET, SOCK_RAW, IPPROTO_ICMP), Err(EPERM));
            assert_eq!(
                std::fs::OpenOptions::new()
                    .write(true)
                    .open("/dev/null")
                    .unwrap_err()
                    .raw_os_error(),
                Some(EPERM)
            );
        })
        .join()
        .unwrap();
    }
}
