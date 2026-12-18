use std::net::IpAddr;

pub fn hostname_string() -> String {
    hostname::get()
        .ok()
        .and_then(|s| s.into_string().ok())
        .unwrap_or_default()
}

pub fn non_internal_ipv4() -> Vec<String> {
    let Ok(ifaces) = if_addrs::get_if_addrs() else {
        return Vec::new();
    };
    let mut ips = Vec::new();
    for iface in ifaces {
        if iface.is_loopback() {
            continue;
        }
        if let IpAddr::V4(v4) = iface.addr.ip() {
            let s = v4.to_string();
            if !ips.contains(&s) {
                ips.push(s);
            }
        }
    }
    ips
}

/// Port of `lanNames` (`src/serve/daemon.mjs:144-150`).
pub fn lan_names(host: Option<&str>, ips: Option<&[String]>) -> Vec<String> {
    let h = host
        .map(str::to_string)
        .unwrap_or_else(hostname_string)
        .to_ascii_lowercase();
    let mut names = vec![format!("{h}.local")];
    let list = ips
        .map(|s| s.to_vec())
        .unwrap_or_else(non_internal_ipv4);
    for ip in list {
        if !names.contains(&ip) {
            names.push(ip);
        }
    }
    names
}

/// Port of `urlLines` (`src/serve/daemon.mjs:154-156`).
pub fn url_lines(port: u16, scheme: &str, host: Option<&str>, ips: Option<&[String]>) -> Vec<String> {
    lan_names(host, ips)
        .into_iter()
        .map(|name| format!("{scheme}://{name}:{port}/"))
        .collect()
}

pub fn firewall_hint(port: u16) -> String {
    format!(
        "netsh advfirewall firewall add rule name=\"swarm dashboard\" dir=in action=allow protocol=TCP localport={port}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_lines_formats_local_and_ips() {
        let ips = vec!["192.168.1.50".to_string()];
        let lines = url_lines(7331, "https", Some("BOX"), Some(&ips));
        assert_eq!(
            lines,
            vec![
                "https://box.local:7331/",
                "https://192.168.1.50:7331/",
            ]
        );
    }
}
