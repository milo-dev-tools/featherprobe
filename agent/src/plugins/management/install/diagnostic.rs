// Keep release failures local to the installer. A signed CDN URL, resolver
// message, response body or TLS error must never reach a management reply.
use super::{INVALID, NETWORK};
use std::io::ErrorKind;
use ureq::unversioned::{
    resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver},
    transport::NextTimeout,
};

pub(in crate::plugins::management) type InstallResult<T> = Result<T, InstallError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::plugins::management) enum InstallError {
    Plain(&'static str),
    Download(&'static str),
    Verification(&'static str),
}

impl From<&'static str> for InstallError {
    fn from(code: &'static str) -> Self {
        Self::Plain(code)
    }
}

impl InstallError {
    pub(in crate::plugins::management) fn code(self) -> &'static str {
        match self {
            Self::Plain(code) => code,
            Self::Download(_) => NETWORK,
            Self::Verification(_) => INVALID,
        }
    }

    pub(in crate::plugins::management) fn diagnostic(self) -> Option<&'static str> {
        match self {
            Self::Plain(_) => None,
            Self::Download(reason) | Self::Verification(reason) => Some(reason),
        }
    }
}

// The default resolver also returns plain io::Error for getaddrinfo failures.
// Mark them here, before ureq combines resolver, socket and TLS errors. Keep
// its normal address order, filtering and timeout; do not resolve a second time.
#[derive(Debug)]
pub(super) struct ReleaseResolver;

impl Resolver for ReleaseResolver {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        match DefaultResolver::default().resolve(uri, config, timeout) {
            Err(ureq::Error::Io(e)) if e.kind() != ErrorKind::TimedOut => {
                Err(ureq::Error::HostNotFound)
            }
            result => result,
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum Origin {
    GitHub,
    Cdn,
}

impl Origin {
    fn failure(self, github: &'static str, cdn: &'static str) -> InstallError {
        InstallError::Download(match self {
            Self::GitHub => github,
            Self::Cdn => cdn,
        })
    }

    pub(super) fn status(self, status: u16) -> InstallError {
        match status {
            401 | 403 => self.failure("github_forbidden", "cdn_forbidden"),
            404 | 410 => self.failure("github_missing", "cdn_missing"),
            429 => self.failure("github_limited", "cdn_limited"),
            301 | 302 | 303 | 307 | 308 => InstallError::Download("redirect_blocked"),
            _ => self.failure("github_http", "cdn_http"),
        }
    }

    pub(super) fn transport(self, error: ureq::Error) -> InstallError {
        use ureq::Error;
        match error {
            Error::StatusCode(status) => self.status(status),
            Error::HostNotFound => self.failure("github_dns", "cdn_dns"),
            Error::Timeout(_) => self.failure("github_timeout", "cdn_timeout"),
            Error::Io(e) if e.kind() == ErrorKind::TimedOut => {
                self.failure("github_timeout", "cdn_timeout")
            }
            Error::Tls(_) | Error::Rustls(_) => self.failure("github_tls", "cdn_tls"),
            Error::Io(e) if e.get_ref().is_some_and(|cause| cause.is::<rustls::Error>()) => {
                self.failure("github_tls", "cdn_tls")
            }
            Error::ConnectionFailed => self.failure("github_connect", "cdn_connect"),
            Error::Io(e)
                if matches!(
                    e.kind(),
                    ErrorKind::ConnectionRefused
                        | ErrorKind::ConnectionReset
                        | ErrorKind::ConnectionAborted
                        | ErrorKind::NotConnected
                        | ErrorKind::HostUnreachable
                        | ErrorKind::NetworkUnreachable
                        | ErrorKind::NetworkDown
                        | ErrorKind::BrokenPipe
                ) =>
            {
                self.failure("github_connect", "cdn_connect")
            }
            Error::TooManyRedirects | Error::RedirectFailed => {
                InstallError::Download("redirect_blocked")
            }
            _ => NETWORK.into(),
        }
    }
}
