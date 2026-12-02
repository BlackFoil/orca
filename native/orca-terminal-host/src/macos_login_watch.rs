#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::time::Duration;

const REQUIRED_CONSECUTIVE_REJECTIONS: u32 = 3;
const DEFAULT_MIN_REJECTION_SPAN: Duration = Duration::from_secs(30);
const DEFAULT_SLEEP_GAP_THRESHOLD: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginProbeOutcome {
    Accepted,
    Rejected,
    Inconclusive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolverStatus {
    Healthy,
    Unhealthy,
    TransientError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchDecision {
    Continue,
    Retire,
}

/// Pure classifier matching `classifyMacSystemResolverHealth` (`macos-system-resolver-health.ts`):
/// - `"No DNS configuration available"` -> `Unhealthy` (dead Mach bootstrap / configd after GUI logout)
/// - `"DNS configuration"` + `"nameserver["` -> `Healthy`
/// - Anything else -> `TransientError` (never authorizes PTY retirement)
pub fn classify_scutil_dns_output(stdout: &str) -> ResolverStatus {
    if stdout.contains("No DNS configuration available") {
        return ResolverStatus::Unhealthy;
    }
    if stdout.contains("DNS configuration") && stdout.contains("nameserver[") {
        return ResolverStatus::Healthy;
    }
    ResolverStatus::TransientError
}

/// Pure state machine matching `MacosLoginSessionDeathWatch` invariants:
/// - Requires prior arming via a conclusive `Accepted` PAM probe.
/// - Resets rejection accumulation after sleep / App Nap wall-clock gaps.
/// - Never retires on inconclusive probes or transient resolver errors.
/// - Requires sustained conclusive PAM rejections across a minimum span plus confirmed unhealthy resolver.
pub struct LoginSessionWatchMachine {
    armed: bool,
    last_verdict_accepted: bool,
    consecutive_rejections: u32,
    first_rejection_elapsed_ms: Option<u64>,
    min_rejection_span_ms: u64,
    sleep_gap_threshold_ms: u64,
}

impl LoginSessionWatchMachine {
    pub fn new(min_rejection_span: Duration, sleep_gap_threshold: Duration) -> Self {
        Self {
            armed: false,
            last_verdict_accepted: false,
            consecutive_rejections: 0,
            first_rejection_elapsed_ms: None,
            min_rejection_span_ms: min_rejection_span.as_millis() as u64,
            sleep_gap_threshold_ms: sleep_gap_threshold.as_millis() as u64,
        }
    }

    pub fn with_defaults() -> Self {
        Self::new(DEFAULT_MIN_REJECTION_SPAN, DEFAULT_SLEEP_GAP_THRESHOLD)
    }

    /// True when the last PAM probe succeeded, so periodic polls can short-circuit on a healthy resolver
    /// instead of spawning `login(1)` on every tick.
    pub fn can_short_circuit_on_healthy_resolver(&self) -> bool {
        self.last_verdict_accepted
    }

    /// Reset rejection window if a sleep/App Nap wall-clock jump occurred between ticks or during a probe.
    pub fn observe_gap(&mut self, gap_ms: u64) {
        if self.consecutive_rejections > 0 && gap_ms > self.sleep_gap_threshold_ms {
            self.consecutive_rejections = 0;
            self.first_rejection_elapsed_ms = None;
        }
    }

    pub fn observe_probe(
        &mut self,
        now_ms: u64,
        outcome: LoginProbeOutcome,
        resolver: ResolverStatus,
    ) -> WatchDecision {
        match outcome {
            LoginProbeOutcome::Inconclusive => WatchDecision::Continue,
            LoginProbeOutcome::Accepted => {
                self.armed = true;
                self.last_verdict_accepted = true;
                self.consecutive_rejections = 0;
                self.first_rejection_elapsed_ms = None;
                WatchDecision::Continue
            }
            LoginProbeOutcome::Rejected => {
                self.last_verdict_accepted = false;
                if !self.armed {
                    return WatchDecision::Continue;
                }
                let first = *self.first_rejection_elapsed_ms.get_or_insert(now_ms);
                self.consecutive_rejections = self.consecutive_rejections.saturating_add(1);
                if self.consecutive_rejections < REQUIRED_CONSECUTIVE_REJECTIONS {
                    return WatchDecision::Continue;
                }
                if now_ms.saturating_sub(first) < self.min_rejection_span_ms {
                    // Hold at threshold - 1 until the minimum observation span elapses.
                    self.consecutive_rejections = REQUIRED_CONSECUTIVE_REJECTIONS - 1;
                    return WatchDecision::Continue;
                }
                if resolver != ResolverStatus::Unhealthy {
                    self.consecutive_rejections = REQUIRED_CONSECUTIVE_REJECTIONS - 1;
                    return WatchDecision::Continue;
                }
                WatchDecision::Retire
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn drain_child_stdout_bounded(
    mut stdout: std::process::ChildStdout,
    limit: usize,
) -> std::thread::JoinHandle<Result<(Vec<u8>, bool), std::io::Error>> {
    use std::io::Read;
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut truncated = false;
        loop {
            let n = stdout.read(&mut chunk)?;
            if n == 0 {
                break;
            }
            if buf.len() < limit {
                let take = n.min(limit - buf.len());
                buf.extend_from_slice(&chunk[..take]);
                if take < n {
                    truncated = true;
                }
            } else {
                truncated = true;
            }
        }
        Ok((buf, truncated))
    })
}

#[cfg(target_os = "macos")]
fn terminate_child_gracefully(child: &mut std::process::Child, grace: Duration) {
    let pid = child.id() as libc::pid_t;
    if pid > 0 {
        // Send SIGTERM first so expect's trap kills /usr/bin/login before we escalate to SIGKILL.
        // SAFETY: `pid` is the positive PID of our direct un-reaped child process.
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
    let deadline = std::time::Instant::now() + grace;
    while std::time::Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(target_os = "macos")]
pub fn check_macos_resolver_status() -> ResolverStatus {
    use std::process::{Command, Stdio};
    use std::time::Instant;

    const SCUTIL_PATH: &str = "/usr/sbin/scutil";
    const MAX_SCUTIL_BYTES: usize = 256 * 1024;

    let mut child = match Command::new(SCUTIL_PATH)
        .arg("--dns")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return ResolverStatus::TransientError,
    };
    let Some(stdout_pipe) = child.stdout.take() else {
        terminate_child_gracefully(&mut child, Duration::from_millis(200));
        return ResolverStatus::TransientError;
    };
    let reader = drain_child_stdout_bounded(stdout_pipe, MAX_SCUTIL_BYTES);
    let deadline = Instant::now() + Duration::from_millis(1500);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_child_gracefully(&mut child, Duration::from_millis(200));
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                terminate_child_gracefully(&mut child, Duration::from_millis(200));
                break None;
            }
        }
    };
    let Some(st) = status else {
        let _ = reader.join();
        return ResolverStatus::TransientError;
    };
    if !st.success() {
        let _ = reader.join();
        return ResolverStatus::TransientError;
    }
    let Ok(Ok((bytes, _truncated))) = reader.join() else {
        return ResolverStatus::TransientError;
    };
    let text = String::from_utf8_lossy(&bytes);
    classify_scutil_dns_output(&text)
}

#[cfg(target_os = "macos")]
fn lookup_current_user() -> Option<(String, String)> {
    use std::ffi::CStr;
    let uid = unsafe {
        // SAFETY: POSIX `geteuid()` has no preconditions.
        libc::geteuid()
    };
    let mut buf_size: usize = 4096;
    const MAX_BUF_SIZE: usize = 1024 * 1024;
    while buf_size <= MAX_BUF_SIZE {
        let mut pwd = std::mem::MaybeUninit::<libc::passwd>::zeroed();
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let mut buf = vec![0u8; buf_size];
        // SAFETY: `pwd` and `buf` are valid writable buffers of length `buf.len()`, and `result` is a valid out-pointer.
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == libc::ERANGE {
            buf_size = buf_size.saturating_mul(2);
            continue;
        }
        if rc != 0 || result.is_null() {
            return None;
        }
        // SAFETY: `result` is non-null and `rc == 0`, so `pwd` was initialized by `getpwuid_r` with strings inside `buf`.
        let pwd = unsafe { pwd.assume_init() };
        if pwd.pw_name.is_null() || pwd.pw_dir.is_null() {
            return None;
        }
        // SAFETY: Both pointers are NUL-terminated C strings inside `buf`.
        let username = unsafe { CStr::from_ptr(pwd.pw_name) }
            .to_str()
            .ok()?
            .trim()
            .to_string();
        // SAFETY: `pw_dir` is a NUL-terminated C string inside `buf`.
        let homedir = unsafe { CStr::from_ptr(pwd.pw_dir) }
            .to_str()
            .ok()?
            .trim()
            .to_string();
        if username.is_empty() || username.starts_with('-') || homedir.is_empty() {
            return None;
        }
        return Some((username, homedir));
    }
    None
}

#[cfg(target_os = "macos")]
pub fn run_macos_login_pam_probe(shutdown: &std::sync::atomic::AtomicBool) -> LoginProbeOutcome {
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::sync::atomic::Ordering;
    use std::time::Instant;

    const EXPECT_PATH: &str = "/usr/bin/expect";
    const MARKER: &[u8] = b"ORCA_LOGIN_PREFLIGHT_OK";
    const MAX_PROBE_BYTES: usize = 64 * 1024;
    const EXPECT_SCRIPT: &str = "log_user 1; \
        spawn -noecho /usr/bin/login -flpq $env(ORCA_LOGIN_PROBE_USERNAME) /usr/bin/printf ORCA_LOGIN_PREFLIGHT_OK; \
        trap {catch {exec /bin/kill -KILL [exp_pid]}; exit 1} SIGTERM; \
        send \"\\004\"; expect eof; wait; exit 0";

    if shutdown.load(Ordering::Acquire) || !Path::new(EXPECT_PATH).exists() {
        return LoginProbeOutcome::Inconclusive;
    }
    let Some((username, homedir)) = lookup_current_user() else {
        return LoginProbeOutcome::Inconclusive;
    };

    let mut cmd = Command::new(EXPECT_PATH);
    cmd.args(["-c", EXPECT_SCRIPT])
        .env("ORCA_LOGIN_PROBE_USERNAME", username)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if Path::new(&homedir).is_dir() {
        cmd.current_dir(&homedir);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return LoginProbeOutcome::Inconclusive,
    };
    let Some(stdout_pipe) = child.stdout.take() else {
        terminate_child_gracefully(&mut child, Duration::from_millis(500));
        return LoginProbeOutcome::Inconclusive;
    };
    let reader = drain_child_stdout_bounded(stdout_pipe, MAX_PROBE_BYTES);

    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if shutdown.load(Ordering::Acquire) {
            terminate_child_gracefully(&mut child, Duration::from_millis(500));
            let _ = reader.join();
            return LoginProbeOutcome::Inconclusive;
        }
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_child_gracefully(&mut child, Duration::from_millis(500));
                    break None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => {
                terminate_child_gracefully(&mut child, Duration::from_millis(500));
                break None;
            }
        }
    };
    let Some(st) = status else {
        let _ = reader.join();
        return LoginProbeOutcome::Inconclusive;
    };
    let Ok(Ok((bytes, truncated))) = reader.join() else {
        return LoginProbeOutcome::Inconclusive;
    };
    if !st.success() || truncated {
        return LoginProbeOutcome::Inconclusive;
    }
    if bytes.windows(MARKER.len()).any(|w| w == MARKER) {
        LoginProbeOutcome::Accepted
    } else {
        LoginProbeOutcome::Rejected
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_scutil_dns_output_accurately() {
        assert_eq!(
            classify_scutil_dns_output("DNS configuration\n\nresolver #1\n  nameserver[0] : 1.1.1.1\n"),
            ResolverStatus::Healthy
        );
        assert_eq!(
            classify_scutil_dns_output("No DNS configuration available\n"),
            ResolverStatus::Unhealthy
        );
        assert_eq!(
            classify_scutil_dns_output("DNS configuration\n\nresolver #1\n  search domain[0] : local\n"),
            ResolverStatus::TransientError
        );
        assert_eq!(classify_scutil_dns_output(""), ResolverStatus::TransientError);
    }

    #[test]
    fn unarmed_watcher_never_retires() {
        let mut m = LoginSessionWatchMachine::new(Duration::from_secs(10), Duration::from_secs(30));
        for i in 0..5 {
            assert_eq!(
                m.observe_probe(
                    i * 10_000,
                    LoginProbeOutcome::Rejected,
                    ResolverStatus::Unhealthy
                ),
                WatchDecision::Continue
            );
        }
    }

    #[test]
    fn sleep_gap_resets_rejection_window() {
        let mut m = LoginSessionWatchMachine::new(Duration::from_secs(10), Duration::from_secs(30));
        assert_eq!(
            m.observe_probe(0, LoginProbeOutcome::Accepted, ResolverStatus::Healthy),
            WatchDecision::Continue
        );
        assert_eq!(
            m.observe_probe(5_000, LoginProbeOutcome::Rejected, ResolverStatus::Unhealthy),
            WatchDecision::Continue
        );
        assert_eq!(
            m.observe_probe(10_000, LoginProbeOutcome::Rejected, ResolverStatus::Unhealthy),
            WatchDecision::Continue
        );
        // Simulate laptop sleep / App Nap wall-clock jump.
        m.observe_gap(60_000);
        // Next rejection must start a fresh count instead of retiring immediately.
        assert_eq!(
            m.observe_probe(70_000, LoginProbeOutcome::Rejected, ResolverStatus::Unhealthy),
            WatchDecision::Continue
        );
    }

    #[test]
    fn inconclusive_and_transient_resolver_errors_preserve_ptys() {
        let mut m = LoginSessionWatchMachine::new(Duration::from_secs(10), Duration::from_secs(30));
        m.observe_probe(0, LoginProbeOutcome::Accepted, ResolverStatus::Healthy);
        for i in 1..=5 {
            assert_eq!(
                m.observe_probe(
                    i * 10_000,
                    LoginProbeOutcome::Inconclusive,
                    ResolverStatus::Unhealthy
                ),
                WatchDecision::Continue
            );
        }
        assert_eq!(
            m.observe_probe(
                60_000,
                LoginProbeOutcome::Rejected,
                ResolverStatus::TransientError
            ),
            WatchDecision::Continue
        );
        assert_eq!(
            m.observe_probe(
                70_000,
                LoginProbeOutcome::Rejected,
                ResolverStatus::TransientError
            ),
            WatchDecision::Continue
        );
        assert_eq!(
            m.observe_probe(
                80_000,
                LoginProbeOutcome::Rejected,
                ResolverStatus::TransientError
            ),
            WatchDecision::Continue
        );
        // Only once resolver is explicitly unhealthy does the sustained rejection retire.
        assert_eq!(
            m.observe_probe(90_000, LoginProbeOutcome::Rejected, ResolverStatus::Unhealthy),
            WatchDecision::Retire
        );
    }
}
