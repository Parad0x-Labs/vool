fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "get_desktop_runtime_info",
                "pick_folder",
                "reveal_in_file_manager",
                "set_dock_badge",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
