//! Bounded per-session event replay cache isolating slow consumers and retiring
//! terminal attempts so fresh attempts can reclaim capacity without evicting live sessions.

use crate::transport::HostChannel;
use machina_domain::session::SessionScope as ScopeKey;
use machina_ipc_protocol::{
    CatalogQuery, CatalogReply, CommandFrame, EventFrame, HostSessionSnapshot, SessionError,
    SessionScope,
};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::{
    sync::{Notify, oneshot},
    task::JoinHandle,
};

struct SessionState {
    events: VecDeque<EventFrame>,
    evicted_through: u32,
    highest_seen: u32,
    terminal_error: Option<SessionError>,
    terminated_order: Option<u64>,
    pump_running: bool,
    pump_task: Option<JoinHandle<()>>,
}

impl SessionState {
    fn new() -> Self {
        Self {
            events: VecDeque::new(),
            evicted_through: 0,
            highest_seen: 0,
            terminal_error: None,
            terminated_order: None,
            pump_running: false,
            pump_task: None,
        }
    }

    fn is_terminal(&self) -> bool {
        self.terminal_error.is_some()
    }

    fn push(&mut self, frame: EventFrame, capacity: usize) {
        self.highest_seen = frame.sequence.0.get();
        if self.events.len() >= capacity
            && let Some(oldest) = self.events.pop_front()
        {
            self.evicted_through = oldest.sequence.0.get();
        }
        self.events.push_back(frame);
    }

    fn fail(&mut self, err: SessionError, order: u64) {
        if self.terminal_error.is_none() {
            self.terminal_error = Some(err);
            self.terminated_order = Some(order);
        }
        self.pump_running = false;
        self.pump_task = None;
    }

    fn abort_pump(&mut self) {
        self.pump_running = false;
        if let Some(handle) = self.pump_task.take() {
            handle.abort();
        }
    }

    fn lookup(&self, wanted: u32) -> BufferLookup {
        if let Some(frame) = self
            .events
            .iter()
            .find(|frame| frame.sequence.0.get() == wanted)
        {
            return BufferLookup::Ready(Box::new(frame.clone()));
        }
        if wanted <= self.evicted_through || wanted > self.highest_seen.saturating_add(1) {
            return BufferLookup::Err(SessionError::Stale);
        }
        if let Some(err) = self.terminal_error {
            return BufferLookup::Err(err);
        }
        BufferLookup::Pending
    }
}

struct SessionSlot {
    notify: Notify,
    state: Mutex<SessionState>,
}

impl SessionSlot {
    fn new() -> Self {
        Self {
            notify: Notify::new(),
            state: Mutex::new(SessionState::new()),
        }
    }

    fn terminal_order(&self) -> Option<u64> {
        self.state.lock().ok().and_then(|s| s.terminated_order)
    }

    fn is_terminal(&self) -> bool {
        self.state
            .lock()
            .ok()
            .is_some_and(|state| state.is_terminal())
    }

    fn abort_pump(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.abort_pump();
        }
    }

    fn fail_and_notify(&self, err: SessionError, order: u64) {
        if let Ok(mut state) = self.state.lock() {
            state.fail(err, order);
        }
        self.notify.notify_waiters();
    }

    fn shutdown_and_notify(&self, order: u64) {
        if let Ok(mut state) = self.state.lock() {
            state.abort_pump();
            state.fail(SessionError::Unavailable, order);
        }
        self.notify.notify_waiters();
    }

    fn poll(&self, wanted: u32) -> Result<BufferLookup, SessionError> {
        let state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        Ok(state.lookup(wanted))
    }
}

struct SessionsTable {
    stopped: bool,
    slots: HashMap<ScopeKey, Arc<SessionSlot>>,
}

/// Manages one background pump per active session with bounded replay memory.
/// Waiters hold an `Arc<SessionSlot>` directly so retiring a terminal slot from
/// the map never strands in-flight readers.
pub struct EventHub<S> {
    service: Arc<S>,
    replay_capacity: usize,
    max_sessions: usize,
    next_terminal_order: Arc<AtomicU64>,
    sessions: Arc<Mutex<SessionsTable>>,
}

impl<S> EventHub<S>
where
    S: HostChannel + Send + Sync + 'static,
{
    pub fn new(service: Arc<S>, replay_capacity: usize, max_sessions: usize) -> Self {
        Self {
            service,
            replay_capacity: replay_capacity.max(1),
            max_sessions: max_sessions.max(1),
            next_terminal_order: Arc::new(AtomicU64::new(1)),
            sessions: Arc::new(Mutex::new(SessionsTable {
                stopped: false,
                slots: HashMap::new(),
            })),
        }
    }

    pub async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        self.service.discover(query).await
    }

    pub async fn submit(&self, command: CommandFrame) -> Result<(), SessionError> {
        self.service.submit(command).await
    }

    pub async fn snapshot(
        &self,
        scope: &SessionScope,
    ) -> Result<HostSessionSnapshot, SessionError> {
        self.service.snapshot(scope).await
    }

    pub(super) fn owns_attachments(&self) -> bool {
        self.service.owns_attachments()
    }

    pub(super) async fn resume_attached(
        &self,
        previous: &SessionScope,
        command: CommandFrame,
    ) -> Result<(), SessionError> {
        self.service.resume_attached(previous, command).await?;
        if let Ok(mut sessions) = self.sessions.lock()
            && let Some(slot) = sessions.slots.remove(&ScopeKey::from(previous))
        {
            slot.abort_pump();
            slot.fail_and_notify(
                SessionError::Stale,
                self.next_terminal_order.fetch_add(1, Ordering::Relaxed),
            );
        }
        Ok(())
    }

    pub(super) async fn detach_all(&self, attached: &Mutex<Vec<SessionScope>>) {
        let scopes = attached
            .lock()
            .map(|mut a| std::mem::take(&mut *a))
            .unwrap_or_default();
        for scope in scopes {
            self.detach(&scope).await;
        }
    }

    async fn detach(&self, scope: &SessionScope) {
        self.service.detach(scope).await;
        if let Ok(mut sessions) = self.sessions.lock()
            && let Some(slot) = sessions.slots.remove(&ScopeKey::from(scope))
        {
            slot.shutdown_and_notify(self.next_terminal_order.fetch_add(1, Ordering::Relaxed));
        }
    }

    pub async fn next(
        &self,
        scope: &SessionScope,
        after: u32,
        mut cancel: oneshot::Receiver<()>,
    ) -> Result<EventFrame, SessionError> {
        if cancel.try_recv().is_ok() {
            return Err(SessionError::Interrupted);
        }
        let wanted = after.checked_add(1).ok_or(SessionError::Invalid)?;
        let key = ScopeKey::from(scope);
        let slot = self.ensure_session(&key, scope)?;

        loop {
            let notified = slot.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            match slot.poll(wanted)? {
                BufferLookup::Ready(frame) => return Ok(*frame),
                BufferLookup::Err(err) => return Err(err),
                BufferLookup::Pending => {}
            }
            tokio::select! {
                () = notified => {}
                _ = &mut cancel => return Err(SessionError::Interrupted),
            }
        }
    }

    pub fn shutdown(&self) {
        shutdown_sessions(&self.sessions, &self.next_terminal_order);
    }

    fn ensure_session(
        &self,
        key: &ScopeKey,
        scope: &SessionScope,
    ) -> Result<Arc<SessionSlot>, SessionError> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| SessionError::Unavailable)?;
        if guard.stopped {
            return Err(SessionError::Unavailable);
        }

        let slot = if let Some(existing) = guard.slots.get(key) {
            Arc::clone(existing)
        } else {
            retire_terminal_for_conversation(&mut guard.slots, &key.conversation);
            if guard.slots.len() >= self.max_sessions {
                retire_oldest_terminal(&mut guard.slots);
            }
            if guard.slots.len() >= self.max_sessions {
                return Err(SessionError::Unavailable);
            }
            let created = Arc::new(SessionSlot::new());
            guard.slots.insert(key.clone(), Arc::clone(&created));
            created
        };

        let mut state = slot.state.lock().map_err(|_| SessionError::Unavailable)?;
        if !state.pump_running && !state.is_terminal() {
            state.pump_running = true;
            let start_after = state.highest_seen;
            let service = Arc::clone(&self.service);
            let pump_slot = Arc::clone(&slot);
            let scope_owned = scope.clone();
            let capacity = self.replay_capacity;
            let term_seq = Arc::clone(&self.next_terminal_order);
            let handle = tokio::spawn(async move {
                run_pump(
                    service,
                    pump_slot,
                    scope_owned,
                    start_after,
                    capacity,
                    term_seq,
                )
                .await;
            });
            state.pump_task = Some(handle);
        }
        drop(state);
        drop(guard);
        Ok(slot)
    }
}

impl<S> Drop for EventHub<S> {
    fn drop(&mut self) {
        shutdown_sessions(&self.sessions, &self.next_terminal_order);
    }
}

fn shutdown_sessions(sessions: &Mutex<SessionsTable>, next_terminal_order: &AtomicU64) {
    let slots: Vec<Arc<SessionSlot>> = match sessions.lock() {
        Ok(mut guard) => {
            guard.stopped = true;
            guard.slots.drain().map(|(_, slot)| slot).collect()
        }
        Err(_) => return,
    };
    for slot in slots {
        let order = next_terminal_order.fetch_add(1, Ordering::Relaxed);
        slot.shutdown_and_notify(order);
    }
}

enum BufferLookup {
    Ready(Box<EventFrame>),
    Pending,
    Err(SessionError),
}

fn retire_terminal_for_conversation(
    sessions: &mut HashMap<ScopeKey, Arc<SessionSlot>>,
    conversation: &machina_domain::session::Conversation,
) {
    let stale_keys: Vec<ScopeKey> = sessions
        .iter()
        .filter(|(existing_key, slot)| {
            &existing_key.conversation == conversation && slot.is_terminal()
        })
        .map(|(existing_key, _)| existing_key.clone())
        .collect();
    for stale_key in stale_keys {
        if let Some(slot) = sessions.remove(&stale_key) {
            slot.abort_pump();
        }
    }
}

fn retire_oldest_terminal(sessions: &mut HashMap<ScopeKey, Arc<SessionSlot>>) {
    let candidate = sessions
        .iter()
        .filter_map(|(key, slot)| slot.terminal_order().map(|order| (order, key.clone())))
        .min_by_key(|(order, _)| *order)
        .map(|(_, key)| key);
    if let Some(key) = candidate
        && let Some(slot) = sessions.remove(&key)
    {
        slot.abort_pump();
    }
}

async fn run_pump<S>(
    service: Arc<S>,
    slot: Arc<SessionSlot>,
    scope: SessionScope,
    mut last_seq: u32,
    capacity: usize,
    term_seq: Arc<AtomicU64>,
) where
    S: HostChannel + Send + Sync + 'static,
{
    loop {
        match service.next(&scope, last_seq).await {
            Ok(frame) => {
                if !frame.is_next(&scope, last_seq) {
                    let order = term_seq.fetch_add(1, Ordering::Relaxed);
                    slot.fail_and_notify(SessionError::Stale, order);
                    break;
                }
                last_seq = frame.sequence.0.get();
                if let Ok(mut state) = slot.state.lock() {
                    if state.is_terminal() {
                        break;
                    }
                    state.push(frame, capacity);
                } else {
                    break;
                }
                slot.notify.notify_waiters();
            }
            // An idle read can time out without ending the attempt. Retry the
            // same cursor with backoff, even if the service fails immediately.
            Err(SessionError::Timeout) => {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            Err(err) => {
                let order = term_seq.fetch_add(1, Ordering::Relaxed);
                slot.fail_and_notify(err, order);
                break;
            }
        }
    }
}
