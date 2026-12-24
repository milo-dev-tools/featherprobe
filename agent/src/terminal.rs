//! One bounded, byte-oriented output queue per live PTY. Readiness stays
//! asserted until the last byte is drained; a new session gets new fds.
use std::collections::VecDeque;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

pub(super) const QUANTUM: usize = 16 * 1024;
const CAPACITY: usize = 256 * 1024 / super::MAX_TERM_SESSIONS;
const _: () = assert!(CAPACITY >= QUANTUM && CAPACITY.is_power_of_two());

pub(super) fn interest(fd: RawFd, events: i16) -> libc::pollfd {
    libc::pollfd {
        fd,
        events,
        revents: 0,
    }
}

pub(super) fn wait(fds: &mut [libc::pollfd], timeout: Option<Duration>) -> io::Result<()> {
    let ms = timeout.map_or(-1, |d| {
        d.as_nanos().div_ceil(1_000_000).min(i32::MAX as u128) as i32
    });
    if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, ms) } < 0 {
        let e = io::Error::last_os_error();
        // Recompute deadlines in the caller on signal delivery.
        if e.kind() != io::ErrorKind::Interrupted {
            return Err(e);
        }
    }
    Ok(())
}

struct Signal(OwnedFd);
impl Signal {
    fn new() -> io::Result<Self> {
        let fd = unsafe { libc::eventfd(0, libc::EFD_NONBLOCK | libc::EFD_CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(unsafe { OwnedFd::from_raw_fd(fd) }))
    }
    fn fd(&self) -> RawFd {
        self.0.as_raw_fd()
    }
    fn set(&self, ready: bool) {
        // Only switch a 0/1 counter while holding the queue lock. Nothing
        // else reads the eventfd. poll() can observe but cannot consume it.
        let mut value = 1u64;
        loop {
            let n = unsafe {
                if ready {
                    libc::write(self.fd(), (&value as *const u64).cast(), 8)
                } else {
                    libc::read(self.fd(), (&mut value as *mut u64).cast(), 8)
                }
            };
            if n >= 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                return;
            }
        }
    }
}

#[derive(Default)]
struct Buffer {
    bytes: VecDeque<u8>,
    exited: bool,
    cancelled: bool,
}

pub(super) struct Output {
    ready: Signal,
    stop: Signal,
    inner: Mutex<Buffer>,
    space: Condvar,
}

impl Output {
    pub(super) fn new() -> io::Result<Self> {
        Ok(Self {
            ready: Signal::new()?,
            stop: Signal::new()?,
            inner: Mutex::default(),
            space: Condvar::new(),
        })
    }

    pub(super) fn ready_fd(&self) -> RawFd {
        self.ready.fd()
    }

    fn push(&self, mut bytes: &[u8]) -> bool {
        let mut buf = self.inner.lock().unwrap();
        while !bytes.is_empty() {
            while buf.bytes.len() == CAPACITY && !buf.cancelled {
                buf = self.space.wait(buf).unwrap();
            }
            if buf.cancelled {
                return false;
            }
            let empty = buf.bytes.is_empty();
            let n = bytes.len().min(CAPACITY - buf.bytes.len());
            buf.bytes.extend(&bytes[..n]);
            if empty {
                self.ready.set(true);
            }
            bytes = &bytes[n..];
        }
        true
    }

    /// None means idle. A zero-length read means EOF after all output.
    pub(super) fn take(&self, dst: &mut [u8]) -> Option<usize> {
        let mut buf = self.inner.lock().unwrap();
        if buf.bytes.is_empty() {
            return buf.exited.then_some(0);
        }
        let full = buf.bytes.len() == CAPACITY;
        let n = dst.len().min(buf.bytes.len());
        let (a, b) = buf.bytes.as_slices();
        let first = a.len().min(n);
        dst[..first].copy_from_slice(&a[..first]);
        dst[first..n].copy_from_slice(&b[..n - first]);
        buf.bytes.drain(..n);
        if buf.bytes.is_empty() && !buf.exited {
            self.ready.set(false);
        }
        if full {
            self.space.notify_one();
        }
        Some(n)
    }

    pub(super) fn cancelled(&self) -> bool {
        self.inner.lock().unwrap().cancelled
    }

    pub(super) fn cancel(&self) {
        let mut buf = self.inner.lock().unwrap();
        if !buf.cancelled {
            buf.cancelled = true;
            // Wake both possible waits: idle on the master or blocked on space.
            self.stop.set(true);
            self.space.notify_one();
        }
    }

    pub(super) fn finish(&self) {
        let mut buf = self.inner.lock().unwrap();
        buf.exited = true;
        if buf.bytes.is_empty() {
            self.ready.set(true);
        }
    }

    pub(super) fn read_pty(&self, master: RawFd) {
        let mut buf = [0u8; 8192];
        let mut fds = [
            interest(master, libc::POLLIN),
            interest(self.stop.fd(), libc::POLLIN),
        ];
        loop {
            if wait(&mut fds, None).is_err() || fds[1].revents != 0 {
                return;
            }
            if fds[0].revents == 0 {
                continue;
            }
            let n = unsafe { libc::read(master, buf.as_mut_ptr().cast(), buf.len()) };
            if n > 0 {
                if !self.push(&buf[..n as usize]) {
                    return;
                }
            } else if n == 0 {
                return;
            } else {
                match io::Error::last_os_error().kind() {
                    io::ErrorKind::Interrupted => continue,
                    io::ErrorKind::WouldBlock
                        if fds[0].revents & (libc::POLLHUP | libc::POLLERR) == 0 =>
                    {
                        continue
                    }
                    _ => return, // EIO when the slave closes
                }
            }
        }
    }
}

/// A large paste into a busy PTY must not block other sessions, timers or
/// protocol control frames. Keep unwritten bytes until POLLOUT.
#[derive(Default)]
pub(super) struct Input(VecDeque<u8>);
const INPUT_CAP: usize = 256 * 1024;

impl Input {
    pub(super) fn enqueue(&mut self, data: &[u8]) -> bool {
        if data.len() > INPUT_CAP - self.0.len() {
            return false;
        }
        self.0.extend(data);
        true
    }

    pub(super) fn pending(&self) -> bool {
        !self.0.is_empty()
    }

    pub(super) fn flush(&mut self, fd: RawFd) {
        let data = self.0.as_slices().0;
        if data.is_empty() {
            return;
        }
        let n = unsafe { libc::write(fd, data.as_ptr().cast(), data.len().min(QUANTUM)) };
        if n > 0 {
            self.0.drain(..n as usize);
            if self.0.is_empty() && self.0.capacity() > QUANTUM {
                self.0 = VecDeque::new();
            }
        } else if n == 0
            || !matches!(
                io::Error::last_os_error().kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
            )
        {
            // The slave has hung up; the reader will deliver EOF.
            self.0.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn full_input_keeps_order_and_rejects_complete_frames() {
        use std::io::Read;
        use std::os::unix::net::UnixStream;
        let (tx, mut rx) = UnixStream::pair().unwrap();
        tx.set_nonblocking(true).unwrap();
        rx.set_nonblocking(true).unwrap();
        let expected = (0..INPUT_CAP).map(|i| (i % 251) as u8).collect::<Vec<_>>();
        let mut q = Input::default();
        assert!(q.enqueue(&expected));
        assert!(!q.enqueue(b"overflow"));
        for _ in 0..64 {
            q.flush(tx.as_raw_fd());
        }
        let mut bytes = Vec::new();
        for _ in 0..64 {
            let _ = rx.read_to_end(&mut bytes);
            if !q.pending() {
                break;
            }
            q.flush(tx.as_raw_fd());
        }
        assert_eq!(bytes, expected);
        assert!(!q.pending());
    }

    fn ready(q: &Output) -> bool {
        let mut fds = [interest(q.ready_fd(), libc::POLLIN)];
        wait(&mut fds, Some(Duration::ZERO)).unwrap();
        fds[0].revents != 0
    }

    #[test]
    fn level_triggered_until_empty_and_exit_follows_bytes() {
        let q = Output::new().unwrap();
        let mut buf = [0; 3];
        assert!(!ready(&q));
        assert!(q.push(b"ab") && q.push(b"cd"));
        assert!(ready(&q));
        assert_eq!(q.take(&mut buf), Some(3));
        assert_eq!(&buf, b"abc");
        assert!(ready(&q));
        assert_eq!(q.take(&mut buf), Some(1));
        assert_eq!(buf[0], b'd');
        assert!(!ready(&q));
        assert!(q.push(b"end"));
        q.finish();
        assert_eq!(q.take(&mut buf), Some(3));
        assert!(ready(&q));
        assert_eq!(q.take(&mut buf), Some(0));
    }

    #[test]
    fn cancellation_unblocks_full_queue() {
        let q = Arc::new(Output::new().unwrap());
        assert!(q.push(&vec![0; CAPACITY]));
        let child = q.clone();
        let t = std::thread::spawn(move || child.push(&[1]));
        q.cancel();
        assert!(!t.join().unwrap());
        assert_eq!(q.inner.lock().unwrap().bytes.len(), CAPACITY);
    }

    #[test]
    fn pressure_preserves_order_across_wraps() {
        let q = Arc::new(Output::new().unwrap());
        let child = q.clone();
        let t = std::thread::spawn(move || {
            for i in 0..=255 {
                assert!(child.push(&[i; 4093]));
            }
            child.finish();
        });
        let mut dst = [0; 7169];
        let mut count = 0;
        loop {
            let mut fds = [interest(q.ready_fd(), libc::POLLIN)];
            wait(&mut fds, Some(Duration::from_secs(3))).unwrap();
            let n = q.take(&mut dst).expect("missing wake");
            if n == 0 {
                break;
            }
            for byte in &dst[..n] {
                assert_eq!(*byte, (count / 4093) as u8);
                count += 1;
            }
        }
        assert_eq!(count, 4093 * 256);
        t.join().unwrap();
    }
}
