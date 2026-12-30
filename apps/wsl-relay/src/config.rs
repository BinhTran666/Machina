//! Host-bound relay configuration and safe argv-only `wsl.exe` launch builder.

use machina_platform::{AuthSecret, DistroId, ExecutionHost, TransportError};
use std::{path::Path, process::Command, time::Duration};

/// Relay configuration requiring an explicit, validated WSL distribution identity.
#[derive(Clone)]
pub struct RelayConfig {
    pub distro: DistroId,
    pub client_secret: AuthSecret,
    pub upstream_secret: AuthSecret,
    pub max_frame_bytes: usize,
    pub handshake_timeout: Duration,
    pub write_timeout: Duration,
    pub max_connections: usize,
}

impl RelayConfig {
    #[must_use]
    pub fn bound_host(&self) -> ExecutionHost {
        ExecutionHost::Wsl(self.distro.clone())
    }
}

/// Safe `wsl.exe` command builder passing no shell strings and no secrets in argv.
#[derive(Debug, Clone)]
pub struct WslLaunchSpec {
    pub distro: DistroId,
    pub bridge_binary: String,
    pub upstream_endpoint: String,
    pub secret_file: String,
}

impl WslLaunchSpec {
    pub fn args(&self) -> Result<Vec<String>, TransportError> {
        if self.bridge_binary.is_empty()
            || self.upstream_endpoint.is_empty()
            || self.secret_file.is_empty()
            || self.bridge_binary.chars().any(char::is_control)
            || self.upstream_endpoint.chars().any(char::is_control)
            || self.secret_file.chars().any(char::is_control)
        {
            return Err(TransportError::InvalidFrame);
        }
        Ok(vec![
            "-d".to_owned(),
            self.distro.as_str().to_owned(),
            "--exec".to_owned(),
            self.bridge_binary.clone(),
            "bridge".to_owned(),
            "--distro".to_owned(),
            self.distro.as_str().to_owned(),
            "--endpoint".to_owned(),
            self.upstream_endpoint.clone(),
            "--secret-file".to_owned(),
            self.secret_file.clone(),
        ])
    }

    pub fn build_command(&self) -> Result<Command, TransportError> {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(self.args()?);
        Ok(cmd)
    }

    pub fn secret_file_path(&self) -> &Path {
        Path::new(&self.secret_file)
    }
}
