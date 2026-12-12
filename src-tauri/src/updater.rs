use std::{sync::Mutex, time::Duration};

use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{App, AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Config, Update, UpdaterExt};

const CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const STATUS_EVENT: &str = "app-update-status";

#[derive(Default)]
pub(crate) struct PendingUpdate {
    operation: tauri::async_runtime::Mutex<UpdateState>,
    status: Mutex<StatusSnapshot>,
}

#[derive(Default)]
struct UpdateState {
    cached: Option<CachedUpdate>,
    installed: bool,
}

struct CachedUpdate {
    version: Version,
    update: Update,
    bytes: Vec<u8>,
}

#[derive(Clone, Default, Serialize)]
pub(crate) struct StatusSnapshot {
    revision: u64,
    #[serde(flatten)]
    status: UpdateStatus,
}

#[derive(Clone, Default, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum UpdateStatus {
    #[default]
    Disabled,
    Checking,
    Current,
    Downloading {
        version: String,
    },
    Ready {
        version: String,
        notes: Option<String>,
        error: Option<String>,
    },
    Installing,
    Installed,
    Error {
        message: String,
    },
}

impl PendingUpdate {
    fn publish(&self, app: &AppHandle, status: UpdateStatus) {
        let snapshot = {
            let mut snapshot = self.status.lock().unwrap();
            snapshot.revision += 1;
            snapshot.status = status;
            snapshot.clone()
        };
        let _ = app.emit_to("main", STATUS_EVENT, snapshot);
    }
}

impl CachedUpdate {
    fn ready(&self, error: Option<String>) -> UpdateStatus {
        UpdateStatus::Ready {
            version: self.update.version.clone(),
            notes: self.update.body.clone(),
            error,
        }
    }
}

fn is_loopback_fixture(url: &tauri::Url) -> bool {
    cfg!(debug_assertions)
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))
}

pub(crate) fn setup(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let Some(raw) = app.config().plugins.0.get("updater") else {
        return Ok(());
    };
    let config = Config::deserialize(raw.clone())?;
    let fixture = config.dangerous_insecure_transport_protocol
        && !config.endpoints.is_empty()
        && config.endpoints.iter().all(is_loopback_fixture);
    let production = !config.dangerous_insecure_transport_protocol
        && !config.endpoints.is_empty()
        && config.endpoints.iter().all(|url| url.scheme() == "https");
    if config.pubkey.trim().is_empty()
        || !config.require_signed_version
        || config.allow_downgrades
        || config.dangerous_accept_invalid_certs
        || config.dangerous_accept_invalid_hostnames
        || config
            .endpoints
            .iter()
            .any(|url| !url.username().is_empty() || url.password().is_some())
        || (!fixture && !production)
    {
        return Err("更新配置需要签名公钥、版本签名和 HTTPS 更新源".into());
    }
    app.handle()
        .plugin(tauri_plugin_updater::Builder::new().build())?;
    app.manage(UpdateMode { fixture });
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        loop {
            check_app_update(handle.clone()).await;
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
    Ok(())
}

struct UpdateMode {
    fixture: bool,
}

#[tauri::command]
pub(crate) fn app_update_status(app: AppHandle) -> StatusSnapshot {
    app.state::<PendingUpdate>().status.lock().unwrap().clone()
}

#[tauri::command]
pub(crate) async fn check_app_update(app: AppHandle) {
    let Some(mode) = app.try_state::<UpdateMode>() else {
        return;
    };
    let pending = app.state::<PendingUpdate>();
    let Ok(mut state) = pending.operation.try_lock() else {
        return;
    };
    if state.installed {
        return;
    }

    if state.cached.is_none() {
        pending.publish(&app, UpdateStatus::Checking);
    }
    let status = match check_and_download(&app, &pending, &mut state, mode.fixture).await {
        Ok(status) => status,
        Err(message) => match &state.cached {
            Some(cached) => cached.ready(Some(message)),
            None => UpdateStatus::Error { message },
        },
    };
    pending.publish(&app, status);
}

async fn check_and_download(
    app: &AppHandle,
    pending: &PendingUpdate,
    state: &mut UpdateState,
    fixture: bool,
) -> Result<UpdateStatus, String> {
    let updater = app
        .updater_builder()
        .configure_client(move |client| {
            // The pinned updater applies this client configuration to both requests.
            let client = client.timeout(REQUEST_TIMEOUT).https_only(!fixture);
            if fixture {
                client.redirect(reqwest::redirect::Policy::none())
            } else {
                client
            }
        })
        .build()
        .map_err(|error| error.to_string())?;
    let Some(update) = updater.check().await.map_err(|error| error.to_string())? else {
        return Ok(state
            .cached
            .as_ref()
            .map_or(UpdateStatus::Current, |cached| cached.ready(None)));
    };

    let version = Version::parse(&update.version).map_err(|error| error.to_string())?;
    if let Some(cached) = &state.cached {
        if !version.cmp_precedence(&cached.version).is_gt() {
            return Ok(cached.ready(None));
        }
    }
    let url = &update.download_url;
    if (fixture && !is_loopback_fixture(url))
        || (!fixture && url.scheme() != "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("更新包下载地址不符合当前更新源配置".into());
    }
    if state.cached.is_none() {
        pending.publish(
            app,
            UpdateStatus::Downloading {
                version: update.version.clone(),
            },
        );
    }
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|error| error.to_string())?;
    let cached = CachedUpdate {
        version,
        update,
        bytes,
    };
    let status = cached.ready(None);
    state.cached = Some(cached);
    Ok(status)
}

#[tauri::command]
pub(crate) async fn install_app_update(app: AppHandle, version: String) -> Result<(), String> {
    let pending = app.state::<PendingUpdate>();
    // A click can arrive just as a background check starts. Validate against its final cache.
    let mut state = pending.operation.lock().await;
    if !state
        .cached
        .as_ref()
        .is_some_and(|cached| cached.update.version == version)
    {
        return Err("该版本已不可安装，请重新检查".into());
    }
    let cached = state.cached.take().expect("matching cached update");
    pending.publish(&app, UpdateStatus::Installing);
    // Installation can block and may dispatch work to the native main thread.
    let (cached, result) = tauri::async_runtime::spawn_blocking(move || {
        let result = cached
            .update
            .install(&cached.bytes)
            .map_err(|error| error.to_string());
        (cached, result)
    })
    .await
    .map_err(|error| {
        let message = error.to_string();
        pending.publish(
            &app,
            UpdateStatus::Error {
                message: message.clone(),
            },
        );
        message
    })?;
    if let Err(message) = result {
        pending.publish(&app, cached.ready(Some(message.clone())));
        state.cached = Some(cached);
        return Err(message);
    }
    state.installed = true;
    pending.publish(&app, UpdateStatus::Installed);
    Ok(())
}

#[tauri::command]
pub(crate) fn restart_after_update(app: AppHandle) -> Result<(), String> {
    let pending = app.state::<PendingUpdate>();
    if !matches!(
        pending.status.lock().unwrap().status,
        UpdateStatus::Installed
    ) {
        return Err("尚未完成更新安装".into());
    }
    app.restart();
}
