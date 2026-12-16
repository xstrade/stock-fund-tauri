use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{App, AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Config, Update, UpdaterExt};

const CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);
const STATUS_EVENT: &str = "app-update-status";

#[derive(Default)]
pub(crate) struct PendingUpdate {
    check: tauri::async_runtime::Mutex<()>,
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
    current_version: String,
    #[serde(flatten)]
    status: UpdateStatus,
}

#[derive(Clone, Default, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum UpdateStatus {
    #[default]
    Disabled,
    Checking {
        cached: Option<InstallableUpdate>,
    },
    Current,
    Downloading {
        version: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        cached: Option<InstallableUpdate>,
    },
    Verifying {
        version: String,
        cached: Option<InstallableUpdate>,
    },
    Ready {
        version: String,
        notes: Option<String>,
        error: Option<UpdateFailure>,
    },
    Installing {
        version: String,
    },
    Installed {
        version: String,
    },
    Error {
        error: UpdateFailure,
    },
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum UpdateFailure {
    Check,
    Download,
    Verify,
    Install,
}

impl UpdateFailure {
    fn log(self, error: impl std::fmt::Display) -> Self {
        eprintln!("Application update: {error}");
        self
    }
}

#[derive(Clone, Serialize)]
struct InstallableUpdate {
    version: String,
    notes: Option<String>,
}

impl PendingUpdate {
    fn publish(&self, app: &AppHandle, status: UpdateStatus) {
        self.record(app, status, true);
    }

    fn record(&self, app: &AppHandle, status: UpdateStatus, emit: bool) {
        let snapshot = {
            let mut snapshot = self.status.lock().unwrap();
            if matches!(
                status,
                UpdateStatus::Downloading { .. } | UpdateStatus::Verifying { .. }
            ) && matches!(
                snapshot.status,
                UpdateStatus::Installing { .. } | UpdateStatus::Installed { .. }
            ) {
                return;
            }
            snapshot.revision += 1;
            snapshot.status = status;
            emit.then(|| snapshot.clone())
        };
        if let Some(snapshot) = snapshot {
            let _ = app.emit_to("main", STATUS_EVENT, snapshot);
        }
    }
}

impl CachedUpdate {
    fn installable(&self) -> InstallableUpdate {
        InstallableUpdate {
            version: self.update.version.clone(),
            notes: self.update.body.clone(),
        }
    }

    fn ready(&self, error: Option<UpdateFailure>) -> UpdateStatus {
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
    app.state::<PendingUpdate>()
        .status
        .lock()
        .unwrap()
        .current_version = app.package_info().version.to_string();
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
    let Ok(_check) = pending.check.try_lock() else {
        return;
    };
    let (cached_version, installable) = {
        let Ok(state) = pending.operation.try_lock() else {
            return;
        };
        if state.installed {
            return;
        }
        let cached_version = state.cached.as_ref().map(|cached| cached.version.clone());
        let installable = state.cached.as_ref().map(CachedUpdate::installable);
        pending.publish(
            &app,
            UpdateStatus::Checking {
                cached: installable.clone(),
            },
        );
        (cached_version, installable)
    };
    let result =
        check_and_download(&app, &pending, cached_version, installable, mode.fixture).await;
    let mut state = pending.operation.lock().await;
    if state.installed {
        return;
    }
    let status = match result {
        Ok(Some(cached)) => {
            let status = cached.ready(None);
            state.cached = Some(cached);
            status
        }
        Ok(None) => state
            .cached
            .as_ref()
            .map_or(UpdateStatus::Current, |cached| cached.ready(None)),
        Err(error) => match &state.cached {
            Some(cached) => cached.ready(Some(error)),
            None => UpdateStatus::Error { error },
        },
    };
    pending.publish(&app, status);
}

async fn check_and_download(
    app: &AppHandle,
    pending: &PendingUpdate,
    cached_version: Option<Version>,
    installable: Option<InstallableUpdate>,
    fixture: bool,
) -> Result<Option<CachedUpdate>, UpdateFailure> {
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
        .map_err(|error| UpdateFailure::Check.log(error))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|error| UpdateFailure::Check.log(error))?
    else {
        return Ok(None);
    };

    let version =
        Version::parse(&update.version).map_err(|error| UpdateFailure::Check.log(error))?;
    if cached_version.is_some_and(|cached| !version.cmp_precedence(&cached).is_gt()) {
        return Ok(None);
    }
    let url = &update.download_url;
    if (fixture && !is_loopback_fixture(url))
        || (!fixture && url.scheme() != "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(UpdateFailure::Download.log("更新包下载地址不符合当前更新源配置"));
    }
    let downloading = |downloaded_bytes, total_bytes| UpdateStatus::Downloading {
        version: update.version.clone(),
        downloaded_bytes,
        total_bytes,
        cached: installable.clone(),
    };
    pending.publish(app, downloading(0, None));
    let mut downloaded = 0u64;
    let mut last_emit = None;
    let mut verifying = false;
    let bytes = update
        .download(
            |chunk_size, total| {
                downloaded = downloaded.saturating_add(chunk_size as u64);
                let now = Instant::now();
                let emit =
                    last_emit.is_none_or(|last| now.duration_since(last) >= PROGRESS_INTERVAL);
                if emit {
                    last_emit = Some(now);
                }
                pending.record(
                    app,
                    downloading(
                        downloaded,
                        total.filter(|&size| size != 0 && size >= downloaded),
                    ),
                    emit,
                );
            },
            // The pinned plugin calls this after EOF and before verifying the signature.
            || {
                verifying = true;
                pending.publish(
                    app,
                    UpdateStatus::Verifying {
                        version: update.version.clone(),
                        cached: installable.clone(),
                    },
                )
            },
        )
        .await
        .map_err(|error| {
            let failure = if verifying {
                UpdateFailure::Verify
            } else {
                UpdateFailure::Download
            };
            failure.log(error)
        })?;
    Ok(Some(CachedUpdate {
        version,
        update,
        bytes,
    }))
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
    pending.publish(
        &app,
        UpdateStatus::Installing {
            version: version.clone(),
        },
    );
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
        let error = UpdateFailure::Install.log(error);
        pending.publish(&app, UpdateStatus::Error { error });
        "安装更新失败".to_string()
    })?;
    if let Err(message) = result {
        let error = UpdateFailure::Install.log(message);
        pending.publish(&app, cached.ready(Some(error)));
        state.cached = Some(cached);
        return Err("安装更新失败".into());
    }
    state.installed = true;
    pending.publish(&app, UpdateStatus::Installed { version });
    Ok(())
}

#[tauri::command]
pub(crate) fn restart_after_update(app: AppHandle) -> Result<(), String> {
    let pending = app.state::<PendingUpdate>();
    if !matches!(
        pending.status.lock().unwrap().status,
        UpdateStatus::Installed { .. }
    ) {
        return Err("尚未完成更新安装".into());
    }
    app.restart();
}
