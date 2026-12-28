pub mod agent;
mod code;
mod commands;
pub mod computer_use;
pub mod daily_sync;
/// Browser-preview bridge; debug builds only (see the module docs).
#[cfg(debug_assertions)]
mod devbridge;
pub mod dict;
#[cfg(target_os = "macos")]
pub mod ime_daemon;
#[cfg(target_os = "macos")]
pub mod ime_keys;
#[cfg(target_os = "macos")]
pub mod ime_tis;
pub mod invest;
pub mod lsp;
mod paths;
pub mod remote;
mod state;
pub mod translate;

use std::path::PathBuf;
use std::sync::RwLock;

use tauri::Manager;

use state::AppState;

mod term;

/// The app window, looked up by label.
///
/// Never use `get_webview_window` for this. Tauri answers that call only when
/// every webview attached to the window carries the window's own label
/// (`tauri-2.11.5/src/window/mod.rs:1160`, `is_webview_window`), and bnote
/// attaches child webviews ("study-preview", "creative-preview") to this very
/// window for study mode and the agent preview. The lookup therefore returned
/// `None` for as long as a page was open, and focus mode broke on both sides:
/// locking failed with `NO_WINDOW`, and unlocking silently skipped the restore
/// and left the window at level 25 above every other app.
///
/// `get_window` is a plain label lookup on the window table, so child webviews
/// cannot affect it.
pub fn main_window(app: &tauri::AppHandle) -> Option<tauri::Window> {
    app.get_window("main")
}

/// Menu ids for the items whose key equivalents are deliberately left unset.
#[cfg(target_os = "macos")]
const MENU_QUIT: &str = "menu.quit";
#[cfg(target_os = "macos")]
const MENU_HIDE: &str = "menu.hide";
#[cfg(target_os = "macos")]
const MENU_MINIMIZE: &str = "menu.minimize";
#[cfg(target_os = "macos")]
const MENU_FULLSCREEN: &str = "menu.fullscreen";

/// macOS menu, built by hand so that every key equivalent the app publishes is
/// one we chose.
///
/// AppKit resolves menu key equivalents *before* the webview sees the key: the
/// press is consumed natively and never becomes a DOM `keydown`, so any command
/// bound to that chord (dispatched from `src/commands/globalKeys.ts`) silently
/// never fires. Confirmed empirically on ⌘W in f6b6b44 — with the stock menu
/// disabled the binding started working at once.
///
/// So the rule here is: a chord belongs to bnote's own keybinding layer unless
/// macOS gives us no choice. That costs the app every stock shortcut below,
/// which now reach the DOM and can be bound (or left unbound) in settings:
///
///   ⌘Q  quit              → menu item kept, no key equivalent
///   ⌘H  hide              → menu item kept, no key equivalent
///   ⌘M  minimize          → menu item kept, no key equivalent
///   ⌃⌘F toggle fullscreen → menu item kept, no key equivalent
///   ⌘W  close window      → item dropped entirely (f6b6b44)
///
/// `PredefinedMenuItem` cannot help with this: muda hard-codes its accelerator
/// per item type (`muda-0.19.3/src/items/predefined.rs:317`, `Minimize =>
/// CMD_OR_CTRL + KeyM`) and exposes `set_accelerator` only on plain `MenuItem`
/// (`normal.rs:104`). Hence the four items below are built by hand — the menu
/// stays mouse-reachable, only the chords are given back.
///
/// Two items are dropped rather than rebuilt:
/// - `Hide Others` (⌥⌘H) — no Tauri API for `hideOtherApplications:`, and
///   bnote is a single-window app where it buys nothing.
/// - `Show All`, which only exists to undo `Hide Others`.
///
/// Edit keeps ⌘Z ⌘X ⌘C ⌘V ⌘A on purpose: WKWebView routes the clipboard through
/// those menu items to the `undo:`/`cut:`/`copy:`/`paste:`/`selectAll:`
/// selectors, so removing them would break the clipboard rather than free the
/// chords.
#[cfg(target_os = "macos")]
fn install_menu(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, SubmenuBuilder};

    let pkg = app.package_info();
    let about = AboutMetadata {
        name: Some(pkg.name.clone()),
        version: Some(pkg.version.to_string()),
        ..Default::default()
    };

    let quit = MenuItemBuilder::with_id(MENU_QUIT, format!("Quit {}", pkg.name)).build(app)?;
    let hide = MenuItemBuilder::with_id(MENU_HIDE, format!("Hide {}", pkg.name)).build(app)?;
    let minimize = MenuItemBuilder::with_id(MENU_MINIMIZE, "Minimize").build(app)?;
    let fullscreen = MenuItemBuilder::with_id(MENU_FULLSCREEN, "Toggle Full Screen").build(app)?;

    let app_menu = SubmenuBuilder::new(app, pkg.name.clone())
        .about(Some(about))
        .separator()
        .services()
        .separator()
        .item(&hide)
        .separator()
        .item(&quit)
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view_menu = SubmenuBuilder::new(app, "View").item(&fullscreen).build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .item(&minimize)
        .maximize()
        .separator()
        .build()?;
    let help_menu = SubmenuBuilder::new(app, "Help").build()?;

    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &view_menu, &window_menu, &help_menu])
        .build()?;
    app.set_menu(menu)?;
    Ok(())
}

/// Actions for the key-equivalent-free items `install_menu` builds.
///
/// Quit is the interesting one: it cannot call `AppHandle::exit` directly,
/// because bnote debounces the cursor save and the config write by 300ms
/// (`src/App.tsx`, quit-safety effect) and those flushes live in JS. Exiting
/// from Rust would silently drop whatever the last 300ms held, so the menu
/// hands the request to the frontend, which flushes and then destroys the
/// window — the same path the traffic light's close already takes.
fn handle_menu_event(app: &tauri::AppHandle, event: tauri::menu::MenuEvent) {
    #[cfg(target_os = "macos")]
    {
        use tauri::Emitter;
        match event.id().as_ref() {
            MENU_QUIT => {
                let _ = app.emit("bnote:menu-quit", ());
            }
            MENU_HIDE => {
                let _ = app.hide();
            }
            MENU_MINIMIZE => {
                if let Some(win) = main_window(app) {
                    let _ = win.minimize();
                }
            }
            MENU_FULLSCREEN => {
                if let Some(win) = main_window(app) {
                    let _ = win.set_fullscreen(!win.is_fullscreen().unwrap_or(false));
                }
            }
            _ => {}
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

/// The app data directory (config, keybindings, vimrc).
///
/// An E2E build may redirect it with `--bnote-data-dir=<path>`, so a test run
/// never reads or writes the user's real config, vault MRU or agent state. The
/// flag is compiled in only with the `e2e` feature; a normal build ignores it.
fn data_dir_for(app: &tauri::AppHandle) -> PathBuf {
    #[cfg(feature = "e2e")]
    if let Some(dir) = std::env::args().find_map(|arg| {
        arg.strip_prefix("--bnote-data-dir=")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
    }) {
        return dir;
    }
    app.path()
        .app_data_dir()
        .expect("failed to resolve app data dir")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .enable_macos_default_menu(false)
        .on_menu_event(handle_menu_event)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Inline agent HTML previews: the framed document must come from a
        // non-local scheme, or the app CSP is inherited into it and its inline
        // scripts are blocked (see commands/preview.rs).
        .register_uri_scheme_protocol(commands::preview::SCHEME, |_ctx, request| {
            commands::preview::serve(&request)
        });

    // E2E build only (`tauri build --debug --features e2e`): the embedded
    // WebDriver server plus the execute/log plugin the WebdriverIO service
    // calls through `window.__TAURI__`. A release build never enables this
    // feature, so neither surface is part of the shipped binary.
    #[cfg(feature = "e2e")]
    let builder = builder
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());

    builder
        .setup(|app| {
            let data_dir = data_dir_for(app.handle());
            std::fs::create_dir_all(&data_dir)?;
            // Before anything reads remote settings: a two-service install is
            // reset to the merged layout, with remote disabled until the user
            // generates a key. Idempotent; a failure leaves remote disabled.
            if let Err(e) = remote::settings::migrate(&data_dir) {
                eprintln!("remote settings migration failed: {e}");
            }
            // The agent home (`$HOME/.bnote` or `--bnote-home`) is machine
            // level: create it and start its watcher now, before any vault is
            // opened, so the frontend can read the global config at startup.
            // The E2E build isolates the home with `--bnote-home=<path>`.
            #[cfg(feature = "e2e")]
            if let Some(dir) = std::env::args().find_map(|arg| {
                arg.strip_prefix("--bnote-home=")
                    .filter(|path| !path.is_empty())
                    .map(std::path::PathBuf::from)
            }) {
                agent::home::set_home_override(Some(&dir));
            }
            let home = agent::home::home_dir();
            if let Err(e) = agent::home::ensure_dir(&home) {
                eprintln!("agent home setup failed: {e}");
            }
            // The asset protocol renders the PDFs and boards opened from the
            // home; grant it before any vault opens.
            paths::allow_asset_dir(app.handle(), &home);
            let home_watcher = match commands::vault::start_home_watcher(app.handle()) {
                Ok(handle) => Some(handle),
                Err(e) => {
                    eprintln!("agent home watcher failed: {e}");
                    None
                }
            };

            // The sync connection outlives commands but is not part of AppState:
            // it is per-process (one SSE stream), managed on its own.
            app.manage(daily_sync::client::SyncManager::default());
            app.manage(AppState {
                vault: RwLock::new(None),
                watcher: std::sync::Mutex::new(None),
                home_watcher: std::sync::Mutex::new(home_watcher),
                data_dir,
                sessions: std::sync::Mutex::new(std::collections::HashMap::new()),
                current_note: std::sync::Mutex::new(None),
                code_lsp: std::sync::Mutex::new(std::collections::HashMap::new()),
                code_trees: std::sync::Mutex::new(std::collections::HashMap::new()),
                code_watcher: std::sync::Mutex::new(None),
                terminals: std::sync::Arc::new(term::TermManager::new()),
                scheduler: std::sync::Arc::new(
                    crate::agent::schedule::runtime::Scheduler::default(),
                ),
                invest_db: std::sync::Arc::new(std::sync::Mutex::new(None)),
                longbridge: std::sync::Arc::new(
                    crate::invest::longbridge::LongbridgeService::default(),
                ),
            });

            // The remote channel is process-scoped, like the daily-sync SSE
            // connection: one relay socket, created when the user enables it.
            app.manage(remote::manager::RemoteManager::default());
            // `enabled` is part of the persisted remote settings, so a launch
            // restores the connection without asking the user to toggle again.
            let remote_handle = app.handle().clone();
            let remote_dir = data_dir_for(app.handle());
            tauri::async_runtime::spawn(async move {
                let saved = remote::settings::load_settings(&remote_dir);
                if saved.enabled && remote::settings::has_key() {
                    let manager = remote_handle.state::<remote::manager::RemoteManager>();
                    if let Err(e) = manager.enable(remote_handle.clone()).await {
                        eprintln!("remote auto-enable failed: {e}");
                    }
                }
            });

            #[cfg(target_os = "macos")]
            install_menu(app.handle())?;

            // Warm the dictionary on a background thread: the cold decompression
            // (~5-20ms) is paid there, so the first word lookup finds it hot.
            dict::warm_up();

            // Main window geometry: restored before the event loop starts, so the
            // first frame already has the size and position the user left.
            commands::config::restore_window_bounds(app.handle());

            // Focus mode's "steal back on blur" listener: installed once, from
            // then on focus.rs decides for itself whether to pull the window
            // back (it does nothing while focus mode is not locked).
            commands::focus::install_focus_guard(app.handle());

            // Scheduled agent tasks: one tick loop for the process. The first
            // tick runs at once, so a task that came due while the app was
            // closed fires shortly after launch.
            crate::agent::schedule::runtime::start(app.handle().clone());

            // Stable cursors: the `-[NSCursor set]` interceptor has to exist
            // before the first page asks for a cursor WebKit builds per move
            // (zoom-in cards). It only deduplicates identity; the page's CSS
            // owns the appearance. See commands/cursor/.
            #[cfg(target_os = "macos")]
            commands::cursor::install();

            // Input-source gate: plain keys are held for the few milliseconds
            // between a vim/skill mode change and the WebView's input context
            // taking the new source, so they can never enter the old IME.
            #[cfg(target_os = "macos")]
            ime_keys::install(app.handle().clone());

            // Debug builds also answer on a loopback port so the same UI can be
            // driven from a browser tab (see `devbridge`).
            #[cfg(debug_assertions)]
            devbridge::spawn(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::vault::set_vault,
            commands::vault::get_vault,
            commands::vault::read_tree,
            commands::vault::read_dir,
            commands::vault::list_files,
            commands::files::read_file,
            commands::files::read_file_base64,
            commands::files::write_file,
            commands::files::append_file,
            commands::files::write_file_base64,
            commands::files::create_file,
            commands::files::create_dir,
            commands::files::ensure_dir,
            commands::files::rename_path,
            commands::files::trash_path,
            commands::files::read_home_config,
            commands::files::write_home_config,
            commands::config::load_app_config,
            commands::config::save_app_config,
            commands::config::load_keybindings,
            commands::config::save_keybindings,
            commands::config::read_vimrc,
            commands::config::save_vimrc,
            commands::daily_sync::sync_test,
            commands::daily_sync::sync_connect,
            commands::daily_sync::sync_disconnect,
            commands::daily_sync::sync_status,
            commands::daily_sync::sync_push_days,
            commands::daily_sync::sync_pull_days,
            commands::focus::focus_status,
            commands::focus::focus_lock,
            commands::focus::focus_unlock,
            commands::focus::focus_set_hard_lock,
            commands::focus::focus_set_hard_lock_active,
            commands::cursor::set_pointer_cursor,
            commands::ime::list_input_sources,
            commands::ime::get_current_input_source,
            commands::ime::set_input_source,
            commands::ime::set_ime_key_capture,
            commands::agent::config::agent_get_config,
            commands::agent::config::agent_save_config,
            commands::agent::config::agent_set_mode_selection,
            commands::agent::config::agent_provider_quota,
            commands::agent::session::agent_start_session,
            commands::agent::session::agent_set_session_model,
            commands::agent::config::agent_list_subagents,
            commands::agent::config::agent_default_levels,
            commands::agent::session::agent_send,
            commands::agent::session::agent_submit_message,
            commands::agent::session::agent_queued_inputs,
            commands::agent::session::agent_remove_queued_input,
            commands::agent::session::agent_send_queued_now,
            commands::agent::session::agent_edit_user_message,
            commands::agent::session::agent_abort,
            commands::agent::session::agent_stop_subagent,
            commands::agent::session::agent_jobs,
            commands::agent::session::agent_stop_job,
            commands::agent::session::agent_get_history,
            commands::agent::session::agent_context_breakdown,
            commands::agent::session::agent_set_current_note,
            commands::agent::config::agent_list_skills,
            commands::agent::config::agent_read_skill,
            commands::agent::config::agent_list_project_entries,
            commands::agent::config::agent_mcp_status,
            commands::agent::config::agent_trust_mcp_server,
            commands::agent::config::agent_generate_title,
            commands::agent::session::agent_compact,
            commands::agent::goal::agent_set_goal,
            commands::agent::goal::agent_edit_goal,
            commands::agent::goal::agent_goal_action,
            commands::agent::schedule::agent_schedules,
            commands::agent::schedule::agent_schedule_create,
            commands::agent::schedule::agent_schedule_update,
            commands::agent::schedule::agent_schedule_delete,
            commands::agent::schedule::agent_schedule_action,
            commands::home::agent_home_root,
            commands::home::agent_home_read_dir,
            commands::home::agent_home_create_file,
            commands::home::agent_home_ensure_dir,
            commands::home::agent_home_read_file_base64,
            commands::home::agent_home_trash_path,
            commands::home::agent_home_workspace,
            commands::home::agent_home_sessions_list,
            commands::home::agent_home_sessions_archived,
            commands::home::agent_home_session_archive,
            commands::home::agent_home_session_unarchive,
            commands::home::agent_home_session_delete,
            commands::home::agent_home_read_file,
            commands::home::agent_home_write_file,
            commands::home::agent_home_append_file,
            commands::home::agent_home_set_session_title,
            commands::home::modes::agent_mode_paths,
            commands::home::modes::agent_read_mode_settings,
            commands::home::modes::agent_write_mode_settings,
            commands::home::modes::agent_read_settings_scope,
            commands::home::modes::agent_write_settings_scope,
            commands::home::modes::agent_read_mode_instructions,
            commands::home::modes::agent_write_mode_instructions,
            commands::home::modes::agent_set_mode_root,
            commands::home::modes::agent_output_styles,
            commands::home::history::agent_history,
            commands::agent::session::agent_set_permission_mode,
            commands::agent::session::agent_permission_reply,
            commands::agent::session::agent_question_reply,
            commands::computer_use::computer_use_status,
            commands::computer_use::computer_use_set_enabled,
            commands::computer_use::computer_use_set_allow_system_input,
            commands::computer_use::computer_use_set_app_decision,
            commands::computer_use::computer_use_revoke_app,
            commands::computer_use::computer_use_request_permission,
            commands::remote::remote_status,
            commands::remote::remote_set_enabled,
            commands::remote::remote_set_base_url,
            commands::remote::remote_key_generate,
            commands::remote::remote_key_reveal,
            commands::remote::remote_key_rotate,
            commands::remote::remote_audit_tail,
            commands::remote::remote_set_allowed_projects,
            commands::remote::remote_set_allow_invest,
            commands::remote::agent_live_sessions,
            commands::remote::agent_attach_session,
            commands::preview::agent_preview_put,
            commands::bblog::bblog_sections,
            commands::bblog::bblog_publish,
            commands::materials::import::study_material_ensure,
            commands::materials::import::study_material_delete,
            commands::materials::sessions::study_sessions_list,
            commands::materials::sessions::study_session_set_title,
            commands::materials::import::study_import_pdf,
            commands::agent::preview_study::show_study_preview,
            commands::agent::preview_study::set_study_preview_bounds,
            commands::agent::preview_study::set_study_preview_visible,
            commands::agent::preview_study::set_study_preview_annotation_mode,
            commands::agent::preview_study::set_study_preview_translate,
            commands::agent::preview_study::set_study_preview_read_step,
            commands::agent::preview_study::set_study_preview_read_keys,
            commands::agent::preview_study::set_study_preview_shortcuts,
            commands::agent::preview_study::set_study_preview_zoom,
            commands::agent::preview_study::focus_study_preview,
            commands::agent::preview_study::scroll_study_preview,
            commands::agent::preview_study::merge_study_preview_annotations,
            commands::agent::creative::show_creative_preview,
            commands::agent::creative::set_creative_preview_bounds,
            commands::agent::creative::set_creative_preview_visible,
            commands::agent::creative::close_creative_preview,
            commands::agent::preview_study::close_study_preview,
            commands::agent::preview_study::open_study_url,
            commands::code::preview::code_preview_show,
            commands::code::preview::code_preview_set_bounds,
            commands::code::preview::code_preview_set_visible,
            commands::code::preview::code_preview_close,
            commands::code::preview::code_preview_close_all,
            commands::code::preview::code_preview_focus,
            commands::code::preview::code_preview_action,
            commands::translate::translate_selection,
            commands::translate::translate_get_config,
            commands::translate::translate_save_config,
            commands::translate::translate_test,
            commands::code::files::code_open_project,
            commands::code::files::code_rescan,
            commands::code::files::code_list_dir,
            commands::code::files::code_read_file,
            commands::code::files::code_write_file,
            commands::code::files::code_search,
            commands::code::files::code_search_files,
            commands::code::repo::code_git_status,
            commands::code::repo::code_git_diff,
            commands::code::repo::code_git_stage,
            commands::code::repo::code_git_unstage,
            commands::code::repo::code_git_branches,
            commands::code::repo::code_git_main_repo,
            commands::code::repo::code_worktree_list,
            commands::code::repo::code_worktree_create,
            commands::code::repo::code_worktree_remove,
            commands::code::lsp::code_lsp_resolve,
            commands::code::lsp::code_lsp_start,
            commands::code::lsp::code_lsp_stop,
            commands::code::lsp::code_lsp_status,
            commands::code::lsp::code_lsp_sync,
            commands::code::lsp::code_lsp_close,
            commands::code::lsp::code_lsp_request,
            commands::term::term_open,
            commands::term::term_write,
            commands::term::term_resize,
            commands::term::term_close,
            commands::term::term_close_all,
            commands::invest::market::invest_list_instruments,
            commands::invest::market::invest_set_watch,
            commands::invest::market::invest_kline_query,
            commands::invest::market::invest_kline_import,
            commands::invest::market::invest_snapshot,
            commands::invest::market::invest_quote_overview,
            commands::invest::events::invest_event_add,
            commands::invest::market::invest_snapshot_refresh,
            commands::invest::longbridge::invest_longbridge_sync,
            commands::invest::longbridge::invest_longbridge_kline_sync,
            commands::invest::longbridge::invest_longbridge_account,
            commands::invest::longbridge::invest_longbridge_watchlist,
            commands::invest::market::invest_fund_flow,
            commands::invest::market::invest_financials,
            commands::invest::market::invest_import_data,
            commands::invest::market::invest_list_sectors,
            commands::invest::market::invest_sector_bars,
            commands::invest::market::invest_sector_members,
            commands::invest::docs::invest_ensure_scope_docs,
            commands::invest::docs::invest_list_docs,
            commands::invest::docs::invest_read_doc,
            commands::invest::docs::invest_write_doc,
            commands::invest::docs::invest_search_knowledge,
            commands::invest::docs::invest_graph_view,
            commands::invest::events::invest_events,
            commands::invest::events::invest_recent_events,
            commands::invest::events::invest_ingest_run,
            commands::invest::events::invest_read_sources,
            commands::invest::events::invest_save_sources,
            commands::invest::events::invest_read_quotes,
            commands::invest::events::invest_save_quotes,
            commands::invest::events::invest_read_skill,
            commands::invest::events::invest_write_skill,
            commands::invest::events::invest_skill_learned_edit,
            commands::invest::forecast::invest_forecast_replay,
            commands::invest::forecast::invest_forecast_settle,
            commands::invest::forecast::invest_forecasts,
            commands::invest::forecast::invest_forecast_accuracy,
            commands::invest::forecast::invest_backtest_run,
            commands::invest::forecast::invest_backtest_list,
            commands::invest::forecast::invest_backtest_delete,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Shells are not killed by the OS when this process exits: without
            // this, every closed window would leave its terminals running.
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                if let Some(state) = app.try_state::<AppState>() {
                    let sessions: Vec<_> = state
                        .sessions
                        .lock()
                        .map(|registry| registry.values().cloned().collect())
                        .unwrap_or_default();
                    for session in sessions {
                        session.shutdown();
                    }
                    state.terminals.close_all();
                }
            }
        });
}
