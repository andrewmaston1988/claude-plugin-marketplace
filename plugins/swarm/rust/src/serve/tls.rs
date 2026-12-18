use std::fs;
use std::net::Ipv4Addr;
use std::path::Path;

use rcgen::{
    BasicConstraints, CertificateParams, CidrSubnet, DnType, ExtendedKeyUsagePurpose,
    GeneralSubtree, IsCa, KeyPair, KeyUsagePurpose, NameConstraints, PKCS_ECDSA_P256_SHA256,
    SanType,
};
use serde_json::{Value, json};
use time::OffsetDateTime;
use x509_parser::extensions::GeneralName;
use x509_parser::pem::parse_x509_pem;
use x509_parser::prelude::{FromDer, X509Certificate};

use crate::markers::ms_to_iso;

pub const DAY_MS: i64 = 86_400_000;
const CA_DAYS: i64 = 3650;
const LEAF_DAYS: i64 = 397;
const RENEW_BEFORE_DAYS: i64 = 30;

const PERMITTED_DNS: &[&str] = &["local", "localhost"];
const PERMITTED_IPV4: &[([u8; 4], u8)] = &[
    ([10, 0, 0, 0], 8),
    ([172, 16, 0, 0], 12),
    ([192, 168, 0, 0], 16),
    ([100, 64, 0, 0], 10),
    ([127, 0, 0, 0], 8),
];

fn mask_of(bits: u8) -> [u8; 4] {
    let mut out = [0u8; 4];
    for (i, slot) in out.iter_mut().enumerate() {
        let rem = bits.saturating_sub((8 * i) as u8).min(8);
        *slot = if rem == 0 {
            0
        } else {
            (0xffu16 << (8 - rem)) as u8
        };
    }
    out
}

fn parse_ipv4(s: &str) -> Option<Ipv4Addr> {
    s.parse::<Ipv4Addr>().ok()
}

pub fn permitted(name: &str) -> bool {
    if let Some(ip) = parse_ipv4(name) {
        let octs = ip.octets();
        return PERMITTED_IPV4.iter().any(|(net, bits)| {
            let mask = mask_of(*bits);
            (0..4).all(|i| (octs[i] & mask[i]) == net[i])
        });
    }
    PERMITTED_DNS
        .iter()
        .any(|d| name == *d || name.ends_with(&format!(".{d}")))
}

pub fn expand_names(names: &[String], permits: impl Fn(&str) -> bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |n: &str| {
        let v = n.to_ascii_lowercase();
        if !v.is_empty() && permits(&v) && !out.contains(&v) {
            out.push(v);
        }
    };
    for n in names {
        add(n);
    }
    add("localhost");
    add("127.0.0.1");
    out
}

fn bare_host(names: &[String]) -> String {
    for n in names {
        let lower = n.to_ascii_lowercase();
        if let Some(stem) = lower.strip_suffix(".local") {
            if !stem.is_empty() && !stem.contains('.') {
                return stem.to_string();
            }
        }
    }
    for n in names {
        if parse_ipv4(n).is_none() && !n.is_empty() {
            return n.to_ascii_lowercase();
        }
    }
    "localhost".to_string()
}

fn offset_time(ms: i64) -> OffsetDateTime {
    let secs = ms.div_euclid(1000);
    OffsetDateTime::from_unix_timestamp(secs).unwrap_or(OffsetDateTime::UNIX_EPOCH)
}

fn write_atomic_mode(file: &Path, data: &str, mode: u32, fail_rename: bool) -> Result<(), String> {
    let tmp = file.with_file_name(format!(
        "{}.tmp",
        file.file_name().and_then(|s| s.to_str()).unwrap_or("tls")
    ));
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    let _ = mode;
    if fail_rename {
        return Err(format!("rename blocked: {}", file.display()));
    }
    fs::rename(&tmp, file).map_err(|e| e.to_string())
}

fn parse_cert_der(pem_str: &str) -> Result<Vec<u8>, String> {
    let (_, pem) = parse_x509_pem(pem_str.as_bytes()).map_err(|e| format!("{e}"))?;
    Ok(pem.contents)
}

fn cert_not_after_ms(cert: &X509Certificate<'_>) -> i64 {
    cert.validity().not_after.timestamp() * 1000
}

fn key_matches_cert(key_pem: &str, cert: &X509Certificate<'_>) -> bool {
    let Ok(kp) = KeyPair::from_pem(key_pem) else {
        return false;
    };
    kp.public_key_raw() == cert.public_key().subject_public_key.as_ref()
}

fn verify_signed_by(leaf: &X509Certificate<'_>, ca: &X509Certificate<'_>) -> bool {
    leaf.verify_signature(Some(ca.public_key())).is_ok()
}

struct LoadedCa {
    cert_pem: String,
    key_pem: String,
    cert_der: Vec<u8>,
}

fn load_ca(dir: &Path) -> Option<LoadedCa> {
    let cert_pem = fs::read_to_string(dir.join("ca.crt")).ok()?;
    let key_pem = fs::read_to_string(dir.join("ca.key")).ok()?;
    let cert_der = parse_cert_der(&cert_pem).ok()?;
    let (_, cert) = X509Certificate::from_der(&cert_der).ok()?;
    if !key_matches_cert(&key_pem, &cert) {
        return None;
    }
    Some(LoadedCa {
        cert_pem,
        key_pem,
        cert_der,
    })
}

fn create_ca(at_ms: i64) -> Result<LoadedCa, String> {
    let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).map_err(|e| e.to_string())?;
    let mut params = CertificateParams::default();
    params
        .distinguished_name
        .push(DnType::CommonName, "swarm dashboard CA");
    params
        .distinguished_name
        .push(DnType::OrganizationName, "swarm (andrewmaston1988)");
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let mut permitted_subtrees: Vec<GeneralSubtree> = PERMITTED_DNS
        .iter()
        .map(|d| GeneralSubtree::DnsName((*d).to_string()))
        .collect();
    for (net, bits) in PERMITTED_IPV4 {
        permitted_subtrees.push(GeneralSubtree::IpAddress(CidrSubnet::V4(
            *net,
            mask_of(*bits),
        )));
    }
    params.name_constraints = Some(NameConstraints {
        permitted_subtrees,
        excluded_subtrees: Vec::new(),
    });
    params.not_before = offset_time(at_ms - 60_000);
    params.not_after = offset_time(at_ms + CA_DAYS * DAY_MS);
    params.use_authority_key_identifier_extension = false;

    let cert = params.self_signed(&key_pair).map_err(|e| e.to_string())?;
    let cert_pem = cert.pem();
    let key_pem = key_pair.serialize_pem();
    let cert_der = cert.der().to_vec();
    Ok(LoadedCa {
        cert_pem,
        key_pem,
        cert_der,
    })
}

struct LoadedLeaf {
    cert_pem: String,
    key_pem: String,
    not_after: i64,
}

fn load_leaf(
    dir: &Path,
    ca: &LoadedCa,
    names: &[String],
    at_ms: i64,
    permits: &dyn Fn(&str) -> bool,
) -> Option<LoadedLeaf> {
    let cert_pem = fs::read_to_string(dir.join("server.crt")).ok()?;
    let key_pem = fs::read_to_string(dir.join("server.key")).ok()?;
    let leaf_der = parse_cert_der(&cert_pem).ok()?;
    let (_, leaf) = X509Certificate::from_der(&leaf_der).ok()?;
    let (_, ca_cert) = X509Certificate::from_der(&ca.cert_der).ok()?;
    let not_after = cert_not_after_ms(&leaf);
    let usable = key_matches_cert(&key_pem, &leaf)
        && verify_signed_by(&leaf, &ca_cert)
        && not_after - at_ms > RENEW_BEFORE_DAYS * DAY_MS
        && leaf_covers_x509(&leaf, names, permits);
    usable.then_some(LoadedLeaf {
        cert_pem,
        key_pem,
        not_after,
    })
}

fn issue_leaf(
    ca: &LoadedCa,
    names: &[String],
    at_ms: i64,
    permits: &dyn Fn(&str) -> bool,
) -> Result<LoadedLeaf, String> {
    let ca_key = KeyPair::from_pem(&ca.key_pem).map_err(|e| e.to_string())?;
    let ca_params = CertificateParams::from_ca_cert_pem(&ca.cert_pem).map_err(|e| e.to_string())?;
    let ca_cert = ca_params.self_signed(&ca_key).map_err(|e| e.to_string())?;

    let leaf_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).map_err(|e| e.to_string())?;
    let mut params = CertificateParams::default();
    params
        .distinguished_name
        .push(DnType::CommonName, format!("{} swarm dashboard", bare_host(names)));
    params
        .distinguished_name
        .push(DnType::OrganizationName, "swarm (andrewmaston1988)");
    params.is_ca = IsCa::ExplicitNoCa;
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let sans = expand_names(names, permits);
    for s in sans {
        if let Some(ip) = parse_ipv4(&s) {
            params.subject_alt_names.push(SanType::IpAddress(ip.into()));
        } else if let Ok(ia5) = s.try_into() {
            params.subject_alt_names.push(SanType::DnsName(ia5));
        }
    }
    params.not_before = offset_time(at_ms - 60_000);
    params.not_after = offset_time(at_ms + LEAF_DAYS * DAY_MS);
    params.use_authority_key_identifier_extension = true;

    let leaf_cert = params
        .signed_by(&leaf_key, &ca_cert, &ca_key)
        .map_err(|e| e.to_string())?;
    let cert_pem = leaf_cert.pem();
    let key_pem = leaf_key.serialize_pem();
    let leaf_der = leaf_cert.der().to_vec();
    let (_, parsed) = X509Certificate::from_der(&leaf_der).map_err(|e| format!("{e}"))?;
    let not_after = cert_not_after_ms(&parsed);
    Ok(LoadedLeaf {
        cert_pem,
        key_pem,
        not_after,
    })
}

fn leaf_covers_x509(
    cert: &X509Certificate<'_>,
    names: &[String],
    permits: &dyn Fn(&str) -> bool,
) -> bool {
    let Ok(Some(san_ext)) = cert.subject_alternative_name() else {
        return false;
    };
    let mut dns_names: Vec<String> = Vec::new();
    let mut ipv4s: Vec<[u8; 4]> = Vec::new();
    for gn in &san_ext.value.general_names {
        match gn {
            GeneralName::DNSName(d) => dns_names.push(d.to_ascii_lowercase()),
            GeneralName::IPAddress(b) if b.len() == 4 => {
                ipv4s.push([b[0], b[1], b[2], b[3]]);
            }
            _ => {}
        }
    }
    expand_names(names, permits).into_iter().all(|n| {
        if let Some(ip) = parse_ipv4(&n) {
            ipv4s.contains(&ip.octets())
        } else {
            dns_names.contains(&n)
        }
    })
}

/// Port of `leafCovers(certPem, names, permits)` (`src/serve/tls-ca.mjs:335-338`).
pub fn leaf_covers(cert_pem: &str, names: &[String], permits: &dyn Fn(&str) -> bool) -> bool {
    let Ok(der) = parse_cert_der(cert_pem) else {
        return false;
    };
    let Ok((_, cert)) = X509Certificate::from_der(&der) else {
        return false;
    };
    leaf_covers_x509(&cert, names, permits)
}

#[derive(Debug, Clone)]
pub struct EnsureTlsResult {
    pub key: String,
    pub cert: String,
    pub ca_cert_pem: String,
    pub ca_created: bool,
    pub leaf_issued: bool,
    pub leaf_not_after: i64,
}

impl EnsureTlsResult {
    pub fn to_json(&self) -> Value {
        json!({
            "key": self.key,
            "cert": self.cert,
            "caCertPem": self.ca_cert_pem,
            "caCreated": self.ca_created,
            "leafIssued": self.leaf_issued,
            "leafNotAfter": self.leaf_not_after,
        })
    }
}

/// Port of `ensureTls({ home, names, now })` (`src/serve/tls-ca.mjs:303-332`).
pub fn ensure_tls(
    home: &Path,
    names: &[String],
    at_ms: i64,
    permits: &dyn Fn(&str) -> bool,
    fail_rename: bool,
) -> Result<EnsureTlsResult, String> {
    let dir = home.join("tls");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let (ca, ca_created) = match load_ca(&dir) {
        Some(existing) => (existing, false),
        None => {
            let fresh = create_ca(at_ms)?;
            write_atomic_mode(&dir.join("ca.key"), &fresh.key_pem, 0o600, fail_rename)?;
            write_atomic_mode(&dir.join("ca.crt"), &fresh.cert_pem, 0o644, fail_rename)?;
            (fresh, true)
        }
    };

    let (leaf, leaf_issued) = match load_leaf(&dir, &ca, names, at_ms, permits) {
        Some(existing) => (existing, false),
        None => {
            let fresh = issue_leaf(&ca, names, at_ms, permits)?;
            write_atomic_mode(&dir.join("server.key"), &fresh.key_pem, 0o600, fail_rename)?;
            write_atomic_mode(&dir.join("server.crt"), &fresh.cert_pem, 0o644, fail_rename)?;
            (fresh, true)
        }
    };

    Ok(EnsureTlsResult {
        key: leaf.key_pem,
        cert: leaf.cert_pem,
        ca_cert_pem: ca.cert_pem,
        ca_created,
        leaf_issued,
        leaf_not_after: leaf.not_after,
    })
}

/// Port of `certStatus({ home, names, now })` (`src/serve/tls-ca.mjs:342-379`).
pub fn cert_status(home: &Path, names: &[String], at_ms: i64) -> Value {
    let dir = home.join("tls");
    let ca_path = dir.join("ca.crt");
    let Ok(ca_pem) = fs::read_to_string(&ca_path) else {
        return json!({
            "status": "fail",
            "detail": format!("no CA at {} — start the dashboard with dashboard.https to create one", ca_path.display()),
        });
    };
    let leaf_path = dir.join("server.crt");
    let Ok(leaf_pem) = fs::read_to_string(&leaf_path) else {
        return json!({
            "status": "unknown",
            "detail": format!("CA present at {}, no leaf issued yet — start the dashboard to issue one", ca_path.display()),
        });
    };
    let (ca_der, leaf_der) = match (parse_cert_der(&ca_pem), parse_cert_der(&leaf_pem)) {
        (Ok(c), Ok(l)) => (c, l),
        (Err(e), _) | (_, Err(e)) => {
            return json!({ "status": "fail", "detail": format!("certificate unreadable: {e}") });
        }
    };
    let (ca, leaf) = match (
        X509Certificate::from_der(&ca_der),
        X509Certificate::from_der(&leaf_der),
    ) {
        (Ok((_, c)), Ok((_, l))) => (c, l),
        (Err(e), _) | (_, Err(e)) => {
            return json!({ "status": "fail", "detail": format!("certificate unreadable: {e}") });
        }
    };
    let not_after = cert_not_after_ms(&leaf);
    if !verify_signed_by(&leaf, &ca) {
        return json!({
            "status": "fail",
            "detail": "the leaf is not signed by the current CA — restart the dashboard to re-issue it",
            "notAfter": not_after,
        });
    }
    if not_after <= at_ms {
        return json!({
            "status": "fail",
            "detail": format!("the leaf expired {} — restart the dashboard to re-issue it", ms_to_iso(not_after)),
            "notAfter": not_after,
        });
    }
    if !leaf_covers_x509(&leaf, names, &permitted) {
        return json!({
            "status": "fail",
            "detail": "the leaf does not cover the current names — restart the dashboard to re-issue it",
            "notAfter": not_after,
        });
    }
    let days = (not_after - at_ms).div_euclid(DAY_MS);
    json!({
        "status": "pass",
        "detail": format!("valid {days} days until {}", ms_to_iso(not_after)),
        "notAfter": not_after,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_tls_creates_reloads_renews_and_reports_status() {
        let dir = std::env::temp_dir().join(format!("swarm-tls-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let now = 1_797_508_800_000_i64;
        let names = vec!["mybox.local".to_string(), "192.168.1.50".to_string()];

        assert_eq!(cert_status(&dir, &names, now)["status"], "fail");

        let first = ensure_tls(&dir, &names, now, &permitted, false).unwrap();
        assert!(first.ca_created);
        assert!(first.leaf_issued);
        assert!(leaf_covers(&first.cert, &names, &permitted));
        assert_eq!(cert_status(&dir, &names, now)["status"], "pass");

        // Second call reuses both CA and leaf.
        let second = ensure_tls(&dir, &names, now + DAY_MS, &permitted, false).unwrap();
        assert!(!second.ca_created);
        assert!(!second.leaf_issued);
        assert_eq!(second.cert, first.cert);

        // Adding a new LAN IP re-issues the leaf while keeping the CA.
        let more = vec![
            "mybox.local".to_string(),
            "192.168.1.50".to_string(),
            "10.0.0.5".to_string(),
        ];
        assert_eq!(cert_status(&dir, &more, now)["status"], "fail");
        let third = ensure_tls(&dir, &more, now, &permitted, false).unwrap();
        assert!(!third.ca_created);
        assert!(third.leaf_issued);
        assert!(leaf_covers(&third.cert, &more, &permitted));

        // Within 30 days of expiry re-issues the leaf.
        let near_exp = third.leaf_not_after - 29 * DAY_MS;
        let fourth = ensure_tls(&dir, &more, near_exp, &permitted, false).unwrap();
        assert!(!fourth.ca_created);
        assert!(fourth.leaf_issued);

        let _ = fs::remove_dir_all(&dir);
    }
}
