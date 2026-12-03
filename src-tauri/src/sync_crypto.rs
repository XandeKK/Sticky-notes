use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, KeyInit, Nonce};
use chrono::Utc;
use hkdf::Hkdf;
use qrcode::render::svg;
use qrcode::QrCode;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use x25519_dalek::{PublicKey, StaticSecret};

pub const MAX_CLOCK_SKEW_SECS: i64 = 120;
const MAX_NONCE_CACHE: usize = 2048;

/// Encrypted wire envelope sent over the local network for all authenticated sync operations.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedEnvelope {
    pub protocol_version: i32,
    pub sender_device_id: String,
    pub recipient_device_id: String,
    pub endpoint: String,
    pub timestamp: i64,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
}

/// Bounded in-memory nonce replay cache (prevents replay of captured LAN packets).
#[derive(Default)]
pub struct NonceReplayGuard {
    seen: HashMap<String, i64>,
    order: VecDeque<String>,
}

impl NonceReplayGuard {
    pub fn check_and_record(&mut self, nonce_key: &str, timestamp: i64) -> Result<(), String> {
        let now = Utc::now().timestamp();
        if (now - timestamp).abs() > MAX_CLOCK_SKEW_SECS {
            return Err("Sync message timestamp outside allowed clock-skew window.".to_string());
        }

        // Evict stale entries older than 2x skew window
        let cutoff = now - (MAX_CLOCK_SKEW_SECS * 2);
        while let Some(front) = self.order.front() {
            let expired = self
                .seen
                .get(front)
                .map(|ts| *ts < cutoff)
                .unwrap_or(true);
            if expired || self.order.len() > MAX_NONCE_CACHE {
                if let Some(old) = self.order.pop_front() {
                    self.seen.remove(&old);
                }
            } else {
                break;
            }
        }

        if self.seen.contains_key(nonce_key) {
            return Err("Replayed sync nonce rejected.".to_string());
        }
        self.seen.insert(nonce_key.to_string(), timestamp);
        self.order.push_back(nonce_key.to_string());
        Ok(())
    }
}

/// Ephemeral X25519 keypair used during device pairing.
pub struct EphemeralKeyPair {
    pub secret: StaticSecret,
    pub public_b64: String,
}

impl EphemeralKeyPair {
    pub fn generate() -> Self {
        let secret = StaticSecret::random_from_rng(OsRng);
        let public = PublicKey::from(&secret);
        let public_b64 = BASE64.encode(public.as_bytes());
        Self { secret, public_b64 }
    }

    pub fn derive_pair_credentials(
        &self,
        remote_public_b64: &str,
        pairing_session_id: &str,
        pairing_code: &str,
        server_device_id: &str,
        client_device_id: &str,
    ) -> Result<(String, String), String> {
        let remote_bytes = BASE64
            .decode(remote_public_b64.trim())
            .map_err(|_| "Invalid remote public key encoding.".to_string())?;
        if remote_bytes.len() != 32 {
            return Err("Invalid X25519 public key length.".to_string());
        }
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&remote_bytes);
        let remote_pub = PublicKey::from(arr);

        let shared = self.secret.diffie_hellman(&remote_pub);
        let salt = format!(
            "smart-sticky-notes:pair:v1:{}:{}",
            pairing_session_id, pairing_code
        );
        let hk = Hkdf::<Sha256>::new(Some(salt.as_bytes()), shared.as_bytes());

        let mut aead_key = [0u8; 32];
        let mut auth_token = [0u8; 32];

        let info_aead = format!("aead:{}:{}", server_device_id, client_device_id);
        let info_auth = format!("auth:{}:{}", server_device_id, client_device_id);

        hk.expand(info_aead.as_bytes(), &mut aead_key)
            .map_err(|_| "HKDF expansion failed for encryption key.".to_string())?;
        hk.expand(info_auth.as_bytes(), &mut auth_token)
            .map_err(|_| "HKDF expansion failed for authentication token.".to_string())?;

        Ok((BASE64.encode(aead_key), BASE64.encode(auth_token)))
    }
}

/// Generates a random 6-digit temporary pairing code (000000–999999).
pub fn generate_pairing_code() -> String {
    let mut bytes = [0u8; 4];
    OsRng.fill_bytes(&mut bytes);
    let num = u32::from_be_bytes(bytes) % 1_000_000;
    format!("{:06}", num)
}

/// Computes a salted SHA-256 hash of a peer's bearer auth token for safe server-side storage.
pub fn hash_auth_token(peer_device_id: &str, auth_token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"smart-sticky-notes:token:v1:");
    hasher.update(peer_device_id.as_bytes());
    hasher.update(b":");
    hasher.update(auth_token.as_bytes());
    BASE64.encode(hasher.finalize())
}

/// Constant-time string equality for cryptographic hashes/tokens.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn build_aad(
    protocol_version: i32,
    sender_device_id: &str,
    recipient_device_id: &str,
    endpoint: &str,
    timestamp: i64,
) -> Vec<u8> {
    format!(
        "ssn-sync|v={}|from={}|to={}|ep={}|ts={}",
        protocol_version, sender_device_id, recipient_device_id, endpoint, timestamp
    )
    .into_bytes()
}

/// Encrypts a JSON-serializable payload with ChaCha20-Poly1305 AEAD and fresh 96-bit nonce.
pub fn encrypt_envelope<T: Serialize>(
    shared_secret_b64: &str,
    protocol_version: i32,
    sender_device_id: &str,
    recipient_device_id: &str,
    endpoint: &str,
    payload: &T,
) -> Result<EncryptedEnvelope, String> {
    let key_bytes = BASE64
        .decode(shared_secret_b64.trim())
        .map_err(|_| "Invalid shared secret encoding.".to_string())?;
    if key_bytes.len() != 32 {
        return Err("Invalid shared secret length.".to_string());
    }

    let plaintext =
        serde_json::to_vec(payload).map_err(|e| format!("Failed to serialize payload: {}", e))?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let timestamp = Utc::now().timestamp();

    let aad = build_aad(
        protocol_version,
        sender_device_id,
        recipient_device_id,
        endpoint,
        timestamp,
    );
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key_bytes));
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| "Failed to encrypt sync envelope.".to_string())?;

    Ok(EncryptedEnvelope {
        protocol_version,
        sender_device_id: sender_device_id.to_string(),
        recipient_device_id: recipient_device_id.to_string(),
        endpoint: endpoint.to_string(),
        timestamp,
        nonce_b64: BASE64.encode(nonce_bytes),
        ciphertext_b64: BASE64.encode(ciphertext),
    })
}

/// Decrypts and authenticates a ChaCha20-Poly1305 wire envelope, checking AAD binding and optional replay guard.
pub fn decrypt_envelope<T: DeserializeOwned>(
    shared_secret_b64: &str,
    expected_sender_id: &str,
    expected_recipient_id: &str,
    expected_endpoint: &str,
    envelope: &EncryptedEnvelope,
    replay_guard: Option<&mut NonceReplayGuard>,
) -> Result<T, String> {
    if envelope.sender_device_id != expected_sender_id {
        return Err("Envelope sender mismatch.".to_string());
    }
    if envelope.recipient_device_id != expected_recipient_id {
        return Err("Envelope recipient mismatch.".to_string());
    }
    if envelope.endpoint != expected_endpoint {
        return Err("Envelope endpoint mismatch.".to_string());
    }

    if let Some(guard) = replay_guard {
        let replay_key = format!("{}:{}", envelope.sender_device_id, envelope.nonce_b64);
        guard.check_and_record(&replay_key, envelope.timestamp)?;
    }

    let key_bytes = BASE64
        .decode(shared_secret_b64.trim())
        .map_err(|_| "Invalid shared secret encoding.".to_string())?;
    if key_bytes.len() != 32 {
        return Err("Invalid shared secret length.".to_string());
    }
    let nonce_bytes = BASE64
        .decode(envelope.nonce_b64.trim())
        .map_err(|_| "Invalid nonce encoding.".to_string())?;
    if nonce_bytes.len() != 12 {
        return Err("Invalid nonce length.".to_string());
    }
    let ciphertext = BASE64
        .decode(envelope.ciphertext_b64.trim())
        .map_err(|_| "Invalid ciphertext encoding.".to_string())?;

    let aad = build_aad(
        envelope.protocol_version,
        &envelope.sender_device_id,
        &envelope.recipient_device_id,
        &envelope.endpoint,
        envelope.timestamp,
    );
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key_bytes));
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| "Envelope authentication/decryption failed.".to_string())?;

    serde_json::from_slice(&plaintext).map_err(|e| format!("Failed to parse sync payload: {}", e))
}

/// Strictly validates that an IP address belongs to a private local network or loopback.
/// Rejects public internet addresses so the LAN sync server never serves public internet traffic.
pub fn is_lan_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_lan_or_loopback_v4(v4),
        IpAddr::V6(v6) => is_lan_or_loopback_v6(v6),
    }
}

fn is_lan_or_loopback_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    // 10.0.0.0/8 (RFC 1918)
    o[0] == 10
        // 172.16.0.0/12 (RFC 1918)
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        // 192.168.0.0/16 (RFC 1918)
        || (o[0] == 192 && o[1] == 168)
        // 169.254.0.0/16 (Link-local)
        || (o[0] == 169 && o[1] == 254)
        // 127.0.0.0/8 (Loopback for local tests/ADB reverse)
        || o[0] == 127
        // 100.64.0.0/10 (Tailscale/CGNAT local mesh)
        || (o[0] == 100 && (64..=127).contains(&o[1]))
}

fn is_lan_or_loopback_v6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_lan_or_loopback_v4(mapped);
    }
    let segs = ip.segments();
    ip.is_loopback()
        // fc00::/7 (Unique Local Address)
        || (segs[0] & 0xfe00) == 0xfc00
        // fe80::/10 (Link-local)
        || (segs[0] & 0xffc0) == 0xfe80
}

/// Validates a manual LAN host string (IPv4/IPv6 LAN address or `.local` mDNS hostname).
pub fn validate_lan_host(host: &str) -> Result<String, String> {
    let trimmed = host.trim();
    if trimmed.is_empty() || trimmed.len() > 253 {
        return Err("Enter a valid local IP address or .local hostname.".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('@') || trimmed.contains('?') || trimmed.contains('#') {
        return Err("Host must be a plain local IP address or .local hostname.".to_string());
    }
    if trimmed.eq_ignore_ascii_case("localhost") {
        return Ok("127.0.0.1".to_string());
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        if !is_lan_or_loopback_ip(ip) {
            return Err(
                "Only private local network (LAN) addresses are permitted for synchronization."
                    .to_string(),
            );
        }
        return Ok(ip.to_string());
    }
    // Allow .local mDNS hostnames with safe DNS characters
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with(".local")
        && lower
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
    {
        return Ok(lower);
    }
    Err("Only private LAN IP addresses (e.g. 192.168.x.x, 10.x.x.x) or .local hostnames are allowed.".to_string())
}

/// Renders an inline SVG QR code for the pairing payload (zero external services or JS libs).
pub fn render_qr_svg(payload: &str) -> Result<String, String> {
    let code = QrCode::new(payload.as_bytes())
        .map_err(|e| format!("Failed to encode pairing QR code: {}", e))?;
    Ok(code
        .render::<svg::Color>()
        .min_dimensions(200, 200)
        .quiet_zone(true)
        .dark_color(svg::Color("#111827"))
        .light_color(svg::Color("#ffffff"))
        .build())
}

/// Detects the primary non-loopback LAN IPv4 address for display in pairing QR / instructions.
pub fn detect_lan_ip() -> String {
    local_ip_address::local_ip()
        .ok()
        .filter(|ip| is_lan_or_loopback_ip(*ip) && !ip.is_loopback())
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| "127.0.0.1".to_string())
}
