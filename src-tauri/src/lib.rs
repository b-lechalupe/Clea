// Tauri shell for Clea. The frontend is the unchanged web app
// (`npm run build` -> ../dist); this crate only hosts it in a
// WebView and, from the next phase, serves as the Rust transport
// (reqwest) that bypasses the WebView's CORS rules.
//
// No commands yet: the shell is inert, the web app runs as-is.
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
