//! Cancellation-safe, pure-`std` async notification primitive for waiting on
//! shared driver pump progress without holding a mutex across `.await`.

use std::{
    future::poll_fn,
    sync::Mutex,
    task::{Poll, Waker},
};

struct SignalState {
    version: u64,
    waiters: Vec<Waker>,
}

pub(super) struct Signal {
    state: Mutex<SignalState>,
}

impl Default for Signal {
    fn default() -> Self {
        Self {
            state: Mutex::new(SignalState {
                version: 0,
                waiters: Vec::new(),
            }),
        }
    }
}

impl Signal {
    pub(super) fn version(&self) -> u64 {
        self.state.lock().map_or(0, |guard| guard.version)
    }

    pub(super) fn notify_all(&self) {
        let waiters = match self.state.lock() {
            Ok(mut guard) => {
                guard.version = guard.version.wrapping_add(1);
                std::mem::take(&mut guard.waiters)
            }
            Err(_) => return,
        };
        for waker in waiters {
            waker.wake();
        }
    }

    pub(super) async fn wait_since(&self, seen: u64) -> u64 {
        poll_fn(|cx| {
            let Ok(mut guard) = self.state.lock() else {
                return Poll::Ready(seen);
            };
            if guard.version != seen {
                return Poll::Ready(guard.version);
            }
            guard.waiters.push(cx.waker().clone());
            Poll::Pending
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::Context;

    #[test]
    fn signal_wakes_waiter_when_version_advances() {
        let signal = Signal::default();
        let initial = signal.version();
        let mut fut = Box::pin(signal.wait_since(initial));
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        assert_eq!(fut.as_mut().poll(&mut cx), Poll::Pending);
        signal.notify_all();
        let next = signal.version();
        assert_ne!(next, initial);
        assert_eq!(fut.as_mut().poll(&mut cx), Poll::Ready(next));
    }
}
