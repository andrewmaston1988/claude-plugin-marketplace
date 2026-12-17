use std::io::{self, IsTerminal, Write};

pub fn out(line: &str) {
    let _ = writeln!(io::stdout(), "{line}");
}

pub fn err(line: &str) {
    let _ = writeln!(io::stderr(), "{line}");
}

pub fn use_color() -> bool {
    std::env::var_os("NO_COLOR").is_none() && io::stdout().is_terminal()
}

pub fn dim(text: &str) -> String {
    if use_color() {
        format!("\x1b[2m{text}\x1b[0m")
    } else {
        text.to_string()
    }
}
