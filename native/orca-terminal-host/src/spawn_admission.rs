use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const DEFAULT_MAX_HOST_TERMINALS: usize = 256;
const MAX_OVERRIDE_TERMINALS: usize = 4096;
const MAX_HOST_TERMINALS_ENV_VAR: &str = "ORCA_DAEMON_MAX_HOST_TERMINALS";
const DEFAULT_MAX_CONCURRENT_SPAWNS: usize = 4;
const DEFAULT_BURST_SPACING: Duration = Duration::from_millis(40);

pub fn resolve_max_host_terminals() -> usize {
    std::env::var(MAX_HOST_TERMINALS_ENV_VAR)
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .filter(|&n| (1..=MAX_OVERRIDE_TERMINALS).contains(&n))
        .unwrap_or(DEFAULT_MAX_HOST_TERMINALS)
}

struct PendingSpawn {
    id: u64,
    client_id: String,
    session_id: String,
    request_id: String,
    conn_id: u64,
    canceled: Arc<AtomicBool>,
}

struct AdmissionInner {
    next_id: u64,
    in_flight: usize,
    last_admit_at: Option<Instant>,
    pending: Vec<PendingSpawn>,
}

pub struct SpawnAdmissionController {
    enforce: bool,
    max_host_terminals: usize,
    max_concurrent_spawns: usize,
    burst_spacing: Duration,
    inner: Mutex<AdmissionInner>,
    cv: Condvar,
}

pub struct SpawnAdmissionPermit<'a> {
    controller: &'a SpawnAdmissionController,
    pending_id: u64,
    canceled: Arc<AtomicBool>,
    deadline: Option<Instant>,
    admitted: bool,
    committed: bool,
}

impl SpawnAdmissionPermit<'_> {
    pub fn is_canceled(&self) -> bool {
        self.canceled.load(Ordering::Acquire)
            || self.deadline.is_some_and(|dl| Instant::now() >= dl)
    }

    /// Atomically commit this spawn under the admission mutex so `cancel()` and session
    /// publication are strictly mutually exclusive: if `cancel()` already returned `true`,
    /// `try_commit()` fails; once `try_commit()` returns `Ok(())`, later `cancel()` returns `false`.
    pub fn try_commit(&mut self) -> Result<(), String> {
        let mut guard = self
            .controller
            .inner
            .lock()
            .map_err(|_| "spawn admission lock poisoned".to_string())?;
        if self.canceled.load(Ordering::Acquire)
            || self.deadline.is_some_and(|dl| Instant::now() >= dl)
        {
            guard.pending.retain(|p| p.id != self.pending_id);
            return Err("Terminal creation canceled".into());
        }
        guard.pending.retain(|p| p.id != self.pending_id);
        self.committed = true;
        Ok(())
    }
}

impl Drop for SpawnAdmissionPermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.controller.inner.lock() {
            if self.admitted {
                guard.in_flight = guard.in_flight.saturating_sub(1);
            }
            if !self.committed {
                guard.pending.retain(|p| p.id != self.pending_id);
            }
        }
        self.controller.cv.notify_all();
    }
}

impl SpawnAdmissionController {
    pub fn new(enforce: bool, max_host_terminals: usize) -> Self {
        Self::with_limits(
            enforce,
            max_host_terminals,
            DEFAULT_MAX_CONCURRENT_SPAWNS,
            DEFAULT_BURST_SPACING,
        )
    }

    pub fn with_limits(
        enforce: bool,
        max_host_terminals: usize,
        max_concurrent_spawns: usize,
        burst_spacing: Duration,
    ) -> Self {
        Self {
            enforce,
            max_host_terminals: max_host_terminals.max(1),
            max_concurrent_spawns: max_concurrent_spawns.max(1),
            burst_spacing,
            inner: Mutex::new(AdmissionInner {
                next_id: 1,
                in_flight: 0,
                last_admit_at: None,
                pending: Vec::new(),
            }),
            cv: Condvar::new(),
        }
    }

    /// True if any `createOrAttach` request is waiting in admission or spawning a PTY.
    pub fn has_active_spawns(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.in_flight > 0 || !guard.pending.is_empty())
            .unwrap_or(true)
    }

    /// Acquire a spawn admission permit. Enforces host terminal quota in all modes and
    /// concurrency + burst pacing when `enforce` is true. Honors `cancel()` and `cancel_after_ms`.
    pub fn admit<F>(
        &self,
        client_id: &str,
        session_id: &str,
        request_id: &str,
        conn_id: u64,
        cancel_after_ms: Option<u64>,
        live_session_count: F,
    ) -> Result<SpawnAdmissionPermit<'_>, String>
    where
        F: Fn() -> usize,
    {
        let canceled = Arc::new(AtomicBool::new(false));
        let deadline = cancel_after_ms.map(|ms| Instant::now() + Duration::from_millis(ms));

        let pending_id = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| "spawn admission lock poisoned".to_string())?;
            let id = guard.next_id;
            guard.next_id = guard.next_id.saturating_add(1);
            guard.pending.push(PendingSpawn {
                id,
                client_id: client_id.to_string(),
                session_id: session_id.to_string(),
                request_id: request_id.to_string(),
                conn_id,
                canceled: Arc::clone(&canceled),
            });
            id
        };
        // Declared BEFORE `guard` so `guard` always drops before `permit::drop` re-locks `self.inner`.
        let mut permit = SpawnAdmissionPermit {
            controller: self,
            pending_id,
            canceled: Arc::clone(&canceled),
            deadline,
            admitted: false,
            committed: false,
        };
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "spawn admission lock poisoned".to_string())?;

        loop {
            if canceled.load(Ordering::Acquire) {
                return Err("Terminal creation canceled".into());
            }
            if let Some(dl) = deadline {
                if Instant::now() >= dl {
                    return Err("Terminal creation canceled".into());
                }
            }

            let live = live_session_count();
            if live.saturating_add(guard.in_flight) >= self.max_host_terminals {
                return Err(format!(
                    "Host terminal limit reached ({}/{})",
                    live.saturating_add(guard.in_flight),
                    self.max_host_terminals
                ));
            }

            if self.enforce {
                let mut wait_for: Option<Duration> = None;
                if guard.in_flight >= self.max_concurrent_spawns {
                    wait_for = Some(Duration::from_millis(50));
                } else if (guard.in_flight > 0 || guard.pending.len() > 1)
                    && !self.burst_spacing.is_zero()
                {
                    if let Some(last) = guard.last_admit_at {
                        let elapsed = last.elapsed();
                        if elapsed < self.burst_spacing {
                            wait_for = Some(self.burst_spacing - elapsed);
                        }
                    }
                }

                if let Some(dur) = wait_for {
                    let dur = match deadline {
                        Some(dl) => dur.min(dl.saturating_duration_since(Instant::now())),
                        None => dur,
                    };
                    if dur.is_zero() {
                        return Err("Terminal creation canceled".into());
                    }
                    let (next_guard, _) = self
                        .cv
                        .wait_timeout(guard, dur)
                        .map_err(|_| "spawn admission lock poisoned".to_string())?;
                    guard = next_guard;
                    continue;
                }
            }

            guard.in_flight = guard.in_flight.saturating_add(1);
            guard.last_admit_at = Some(Instant::now());
            permit.admitted = true;
            return Ok(permit);
        }
    }

    pub fn cancel(&self, client_id: &str, session_id: &str, request_id: Option<&str>) -> bool {
        let mut matched = false;
        if let Ok(guard) = self.inner.lock() {
            for pending in &guard.pending {
                if pending.client_id == client_id
                    && pending.session_id == session_id
                    && request_id.is_none_or(|rid| pending.request_id == rid)
                {
                    pending.canceled.store(true, Ordering::Release);
                    matched = true;
                }
            }
        }
        if matched {
            self.cv.notify_all();
        }
        matched
    }

    pub fn cancel_connection(&self, conn_id: u64) {
        let mut matched = false;
        if let Ok(guard) = self.inner.lock() {
            for pending in &guard.pending {
                if pending.conn_id == conn_id {
                    pending.canceled.store(true, Ordering::Release);
                    matched = true;
                }
            }
        }
        if matched {
            self.cv.notify_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::thread;

    #[test]
    fn enforces_host_terminal_quota_in_both_modes() {
        for enforce in [false, true] {
            let ctrl = SpawnAdmissionController::with_limits(enforce, 2, 4, Duration::ZERO);
            let live = Arc::new(AtomicUsize::new(2));
            let err = ctrl
                .admit("c1", "s-over", "req-1", 1, None, || {
                    live.load(Ordering::Acquire)
                })
                .err()
                .expect("should refuse over host quota");
            assert!(
                err.contains("Host terminal limit reached"),
                "unexpected error: {err}"
            );
            assert!(!ctrl.has_active_spawns());
        }
    }

    #[test]
    fn cancel_wakes_waiting_enforced_spawn_immediately() {
        let ctrl = Arc::new(SpawnAdmissionController::with_limits(
            true,
            10,
            1,
            Duration::from_millis(10),
        ));
        let _held = ctrl
            .admit("c1", "s-1", "req-1", 1, None, || 0)
            .expect("first permit");
        assert!(ctrl.has_active_spawns());

        let ctrl_bg = Arc::clone(&ctrl);
        let handle =
            thread::spawn(move || ctrl_bg.admit("c2", "s-2", "req-2", 2, None, || 1).is_err());

        let mut canceled = false;
        for _ in 0..50 {
            // Another client cannot cancel c2's spawn.
            assert!(!ctrl.cancel("c1", "s-2", None));
            if ctrl.cancel("c2", "s-2", Some("req-2")) {
                canceled = true;
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(canceled, "cancelCreateOrAttach should match pending s-2");
        assert!(
            !ctrl.cancel("c2", "s-nonexistent", None),
            "unknown session should return false"
        );
        assert!(
            handle.join().expect("thread join"),
            "waiting admit should fail with cancellation error"
        );
    }

    #[test]
    fn post_admit_cancel_prevents_commit_and_post_commit_cancel_returns_false() {
        let ctrl = SpawnAdmissionController::with_limits(true, 10, 4, Duration::ZERO);

        // Case 1: cancel arrives AFTER admit() returns but BEFORE try_commit() -> try_commit MUST fail.
        let mut p1 = ctrl
            .admit("c1", "s-race", "req-1", 1, None, || 0)
            .expect("admitted");
        assert!(ctrl.cancel("c1", "s-race", Some("req-1")));
        assert!(p1.is_canceled());
        assert!(
            p1.try_commit().is_err(),
            "post-admit cancellation must reject commit so no PTY is orphaned"
        );
        drop(p1);
        assert!(!ctrl.has_active_spawns());

        // Case 2: try_commit() succeeds BEFORE cancel arrives -> cancel MUST return false.
        let mut p2 = ctrl
            .admit("c1", "s-committed", "req-2", 1, None, || 0)
            .expect("admitted");
        assert!(p2.try_commit().is_ok());
        assert!(
            !ctrl.cancel("c1", "s-committed", Some("req-2")),
            "cancel after commit must return false"
        );
        drop(p2);
        assert!(!ctrl.has_active_spawns());
    }

    #[test]
    fn cancel_connection_prevents_post_admit_commit() {
        let ctrl = SpawnAdmissionController::with_limits(true, 10, 4, Duration::ZERO);
        let mut permit = ctrl
            .admit("c1", "s-dc", "req-1", 42, None, || 0)
            .expect("admitted");
        ctrl.cancel_connection(42);
        assert!(permit.is_canceled());
        assert!(permit.try_commit().is_err());
    }

    #[test]
    fn cancel_after_ms_expires_waiting_spawn() {
        let ctrl = SpawnAdmissionController::with_limits(true, 10, 1, Duration::ZERO);
        let _held = ctrl
            .admit("c1", "s-1", "req-1", 1, None, || 0)
            .expect("first permit");
        let err = ctrl
            .admit("c1", "s-2", "req-2", 1, Some(30), || 1)
            .err()
            .expect("should time out via cancel_after_ms");
        assert!(err.contains("canceled"), "unexpected error: {err}");
    }
}
