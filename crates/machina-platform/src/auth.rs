//! Shared-secret generation, private file storage, HMAC-SHA256, and constant-time compare.

#[cfg(any(windows, test))]
mod windows_acl;

use crate::error::TransportError;
use sha2::{Digest, Sha256};
use std::{
    fmt, fs,
    io::{Read, Write},
    path::Path,
    sync::atomic::{Ordering, compiler_fence},
};

const SECRET_LEN: usize = 32;
const MAX_SECRET_FILE_BYTES: u64 = 128;
const HMAC_BLOCK_SIZE: usize = 64;

/// 256-bit mutual-authentication secret. Debug output is always redacted and
/// memory is cleared on drop using safe Rust primitives.
#[derive(Clone)]
pub struct AuthSecret([u8; SECRET_LEN]);

impl AuthSecret {
    pub fn generate() -> Result<Self, TransportError> {
        Ok(Self(random_nonce()?))
    }

    #[must_use]
    pub fn from_bytes(bytes: [u8; SECRET_LEN]) -> Self {
        Self(bytes)
    }

    pub fn from_hex(hex: &str) -> Result<Self, TransportError> {
        Ok(Self(decode_hex_32(hex)?))
    }

    #[must_use]
    pub fn to_hex(&self) -> String {
        encode_hex_32(&self.0)
    }

    #[must_use]
    pub fn as_bytes(&self) -> &[u8; SECRET_LEN] {
        &self.0
    }

    pub fn write_private_file(&self, path: &Path) -> Result<(), TransportError> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(0);
        }
        let mut file = options.open(path).map_err(|_| TransportError::Io)?;
        #[cfg(windows)]
        if let Err(err) = windows_acl::restrict_file_to_owner(path) {
            drop(file);
            if fs::remove_file(path).is_err() {
                // Best-effort cleanup of empty file whose ACL restriction failed.
            }
            return Err(err);
        }
        let hex = self.to_hex();
        let write_result = file
            .write_all(hex.as_bytes())
            .and_then(|()| file.sync_all());
        if write_result.is_err() {
            drop(file);
            if fs::remove_file(path).is_err() {
                // Best-effort cleanup of partially written secret file.
            }
            return Err(TransportError::Io);
        }
        Ok(())
    }

    pub fn read_private_file(path: &Path) -> Result<Self, TransportError> {
        let meta = fs::symlink_metadata(path).map_err(|_| TransportError::Unauthorized)?;
        if !meta.file_type().is_file() {
            return Err(TransportError::Unauthorized);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if (meta.mode() & 0o077) != 0 {
                return Err(TransportError::Unauthorized);
            }
        }
        if meta.len() > MAX_SECRET_FILE_BYTES {
            return Err(TransportError::InvalidFrame);
        }
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(windows_acl::FILE_SHARE_READ);
        }
        let mut file = options.open(path).map_err(|_| TransportError::Io)?;
        let opened_meta = file.metadata().map_err(|_| TransportError::Io)?;
        if opened_meta.len() > MAX_SECRET_FILE_BYTES {
            return Err(TransportError::InvalidFrame);
        }
        #[cfg(windows)]
        windows_acl::verify_owner_only_acl(path)?;
        let mut contents = String::new();
        file.read_to_string(&mut contents)
            .map_err(|_| TransportError::InvalidFrame)?;
        Self::from_hex(contents.trim())
    }
}

impl fmt::Debug for AuthSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("AuthSecret(<redacted>)")
    }
}

impl Drop for AuthSecret {
    fn drop(&mut self) {
        for byte in &mut self.0 {
            *byte = std::hint::black_box(0);
        }
        let _ = std::hint::black_box(&self.0);
        compiler_fence(Ordering::SeqCst);
    }
}

pub fn random_nonce() -> Result<[u8; SECRET_LEN], TransportError> {
    let mut bytes = [0u8; SECRET_LEN];
    getrandom::fill(&mut bytes).map_err(|_| TransportError::Io)?;
    Ok(bytes)
}

pub fn random_id_hex() -> Result<String, TransportError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| TransportError::Io)?;
    Ok(encode_hex_slice(&bytes))
}

/// Computes RFC 2104 HMAC-SHA256 over `message` using a 32-byte key.
#[must_use]
pub fn hmac_sha256(key: &[u8; SECRET_LEN], message: &[u8]) -> [u8; SECRET_LEN] {
    let mut ipad = [0x36u8; HMAC_BLOCK_SIZE];
    let mut opad = [0x5cu8; HMAC_BLOCK_SIZE];
    for (idx, byte) in key.iter().enumerate() {
        ipad[idx] ^= *byte;
        opad[idx] ^= *byte;
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();

    let mut out = [0u8; SECRET_LEN];
    out.copy_from_slice(&outer_digest);
    out
}

/// Compares two 32-byte values without short-circuiting on mismatches.
#[must_use]
pub fn constant_time_eq(a: &[u8; SECRET_LEN], b: &[u8; SECRET_LEN]) -> bool {
    let mut diff = 0u8;
    for (lhs, rhs) in a.iter().zip(b.iter()) {
        diff |= std::hint::black_box(*lhs ^ *rhs);
    }
    std::hint::black_box(diff) == 0
}

pub(crate) fn encode_hex_32(bytes: &[u8; SECRET_LEN]) -> String {
    encode_hex_slice(bytes)
}

pub(crate) fn decode_hex_32(hex: &str) -> Result<[u8; SECRET_LEN], TransportError> {
    let raw = hex.as_bytes();
    if raw.len() != SECRET_LEN * 2 {
        return Err(TransportError::InvalidFrame);
    }
    let mut out = [0u8; SECRET_LEN];
    for (idx, slot) in out.iter_mut().enumerate() {
        let hi = decode_nibble(raw[idx * 2])?;
        let lo = decode_nibble(raw[idx * 2 + 1])?;
        *slot = (hi << 4) | lo;
    }
    Ok(out)
}

fn encode_hex_slice(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from(HEX[usize::from(byte >> 4)]));
        out.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    out
}

fn decode_nibble(byte: u8) -> Result<u8, TransportError> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(TransportError::InvalidFrame),
    }
}
