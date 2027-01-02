//! Narrow shell-only Tauri command handlers.

use crate::bridge::HostBridgeState;
use machina_ipc_protocol::{
    CatalogQuery, CatalogReply, CommandFrame, EventFrame, HostSessionSnapshot, RequestId,
    SessionError, SessionScope, ShellInfo,
};
use tauri::{Runtime, State, Webview};

const SHELL_WEBVIEW_LABEL: &str = "shell";

fn ensure_shell_webview<R: Runtime>(webview: &Webview<R>) -> Result<(), SessionError> {
    if webview.label() == SHELL_WEBVIEW_LABEL {
        Ok(())
    } else {
        Err(SessionError::AuthenticationRequired)
    }
}

#[tauri::command]
pub(crate) fn shell_info() -> ShellInfo {
    ShellInfo::current()
}

#[tauri::command]
pub(crate) async fn agent_host_discover<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, HostBridgeState>,
    query: CatalogQuery,
) -> Result<CatalogReply, SessionError> {
    ensure_shell_webview(&webview)?;
    state.discover(query).await
}

#[tauri::command]
pub(crate) async fn agent_host_submit<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, HostBridgeState>,
    frame: CommandFrame,
) -> Result<(), SessionError> {
    ensure_shell_webview(&webview)?;
    state.submit(frame).await
}

#[tauri::command]
pub(crate) async fn agent_host_next<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, HostBridgeState>,
    scope: SessionScope,
    after: u32,
    request_id: RequestId,
) -> Result<EventFrame, SessionError> {
    ensure_shell_webview(&webview)?;
    state.next(scope, after, request_id).await
}

#[tauri::command]
pub(crate) fn agent_host_cancel_next<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, HostBridgeState>,
    request_id: RequestId,
) -> Result<(), SessionError> {
    ensure_shell_webview(&webview)?;
    state.cancel_next(&request_id)
}

#[tauri::command]
pub(crate) async fn agent_host_snapshot<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, HostBridgeState>,
    scope: SessionScope,
) -> Result<HostSessionSnapshot, SessionError> {
    ensure_shell_webview(&webview)?;
    state.snapshot(scope).await
}
