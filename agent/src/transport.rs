//! Handshake and proxy setup stay synchronous. After that all WebSocket
//! I/O is nonblocking, including TLS and the protocol's automatic replies.
use crate::terminal;
use std::io;
use std::net::TcpStream;
use std::os::fd::{AsRawFd, RawFd};
use tungstenite::{stream::MaybeTlsStream, Error, Message, WebSocket};

type Connection = WebSocket<MaybeTlsStream<TcpStream>>;

pub(super) struct Ws {
    socket: Connection,
    fd: RawFd,
    pending: bool,
}

impl Ws {
    pub(super) fn new(mut socket: Connection) -> io::Result<Self> {
        let tcp = match socket.get_ref() {
            MaybeTlsStream::Plain(s) => s,
            MaybeTlsStream::Rustls(s) => s.get_ref(),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "unknown transport",
                ))
            }
        };
        tcp.set_nonblocking(true)?;
        let _ = tcp.set_nodelay(true);
        let fd = tcp.as_raw_fd();
        let set = |level: i32, name: i32, val: i32| unsafe {
            libc::setsockopt(
                fd,
                level,
                name,
                (&val as *const i32).cast(),
                std::mem::size_of::<i32>() as _,
            );
        };
        set(libc::SOL_SOCKET, libc::SO_KEEPALIVE, 1);
        set(libc::IPPROTO_TCP, libc::TCP_KEEPIDLE, 60);
        set(libc::IPPROTO_TCP, libc::TCP_KEEPINTVL, 15);
        set(libc::IPPROTO_TCP, libc::TCP_KEEPCNT, 4);
        set(libc::IPPROTO_TCP, libc::TCP_USER_TIMEOUT, 120_000);
        // Stop dequeueing PTY data on the first blocked frame. Leave bounded
        // headroom for a plugin reply, metrics, reattach and control frames.
        socket.set_config(|c| c.max_write_buffer_size = 1024 * 1024);
        Ok(Self {
            socket,
            fd,
            pending: false,
        })
    }

    pub(super) fn blocked(&self) -> bool {
        self.pending
            || matches!(self.socket.get_ref(), MaybeTlsStream::Rustls(s) if s.conn.wants_write())
    }

    pub(super) fn interest(&self) -> libc::pollfd {
        let mut events = libc::POLLIN;
        if self.blocked() {
            events |= libc::POLLOUT;
        }
        terminal::interest(self.fd, events)
    }

    pub(super) fn read(&mut self) -> Result<Message, Error> {
        self.socket.read()
    }

    // On WouldBlock tungstenite has already accepted the frame. Retrying
    // send would duplicate data; only flush on the next writable event.
    // WriteBufferFull, in contrast, is fatal to this connection.
    fn written(&mut self, result: Result<(), Error>) -> Result<(), Error> {
        match result {
            Ok(()) => self.pending = false,
            Err(Error::Io(e)) if e.kind() == io::ErrorKind::WouldBlock => self.pending = true,
            Err(e) => return Err(e),
        }
        Ok(())
    }

    pub(super) fn send(&mut self, msg: Message) -> Result<(), Error> {
        let result = self.socket.send(msg);
        self.written(result)
    }

    pub(super) fn flush(&mut self) -> Result<(), Error> {
        let result = self.socket.flush();
        self.written(result)
    }
    pub(super) fn close(&mut self) {
        let _ = self.socket.close(None);
    }
}
