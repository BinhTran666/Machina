use tauri::{Runtime, Url, Webview};

fn destination(label: &str, raw: &str) -> Result<Url, &'static str> {
    if label != "shell" {
        return Err("Local shell only");
    }
    if raw.chars().any(|c| c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
        return Err("Invalid link");
    }
    let url = Url::parse(raw).map_err(|_| "Invalid link")?;
    match url.scheme() {
        "http" | "https" if url.has_host() => Ok(url),
        "mailto" if !url.has_host() && !url.path().is_empty() => Ok(url),
        _ => Err("Unsupported link"),
    }
}

#[tauri::command]
pub(crate) async fn open_system_link<R: Runtime>(
    webview: Webview<R>,
    href: String,
) -> Result<(), &'static str> {
    let url = destination(webview.label(), &href)?;
    open::that_detached(url.as_str()).map_err(|_| "Could not open link")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_shell_can_request_system_web_and_email_links() {
        for raw in [
            "https://example.com/docs",
            "http://example.org/",
            "mailto:dev@example.com",
        ] {
            assert!(destination("shell", raw).is_ok());
            assert!(destination("preview", raw).is_err());
        }
        for raw in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,bad",
            "//example.com",
            "tauri://localhost",
            "mailto://example.com",
            "https://exa\nmple.com",
            "https://example.com/\u{202e}",
        ] {
            assert!(destination("shell", raw).is_err(), "{raw}");
        }
    }
}
