//! Monotonic clock seam for deterministic cancellation timeouts and tests.

use std::time::{Duration, Instant};

/// Supplies elapsed monotonic durations for supervision deadlines.
pub trait Clock: Send + Sync {
    fn now(&self) -> Duration;
}

/// Production monotonic clock anchored to construction time.
pub struct SystemClock {
    origin: Instant,
}

impl SystemClock {
    #[must_use]
    pub fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Duration {
        self.origin.elapsed()
    }
}
