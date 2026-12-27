// Desktop entry point: a thin wrapper over `clea_lib::run()`.
// The windows_subsystem attribute hides the console on release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    clea_lib::run()
}
