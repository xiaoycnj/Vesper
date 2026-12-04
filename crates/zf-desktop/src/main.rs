#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod activity;
#[cfg(windows)]
mod astra;
#[cfg(windows)]
mod browser;
#[cfg(windows)]
mod chatgpt_oauth;
#[cfg(windows)]
mod chatgpt_provider;
#[cfg(windows)]
mod community;
#[cfg(windows)]
mod community_models;
#[cfg(windows)]
mod community_oauth;
#[cfg(windows)]
mod metrics;
#[cfg(windows)]
mod plugin_market;
#[cfg(windows)]
mod plugin_sandbox;
#[cfg(windows)]
mod studio;
#[cfg(windows)]
mod windows;

#[cfg(windows)]
fn main() {
    windows::run();
}

#[cfg(not(windows))]
fn main() {
    eprintln!("The desktop window requires Windows. Use zf serve to open the web workbench.");
}
