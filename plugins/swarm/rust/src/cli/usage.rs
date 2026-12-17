use crate::ui;

pub const USAGE: &str = include_str!("../../../scripts/usage.txt");

pub fn print_usage() {
    ui::err(USAGE.trim_end());
}
