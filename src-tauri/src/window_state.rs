//! Lightweight window size/position/maximized-state persistence.
//!
//! State is stored as JSON in the app config directory so restores remain
//! deterministic even if the app is force-quit, and geometry is validated
//! against the currently attached monitors before it is applied.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{
    LogicalPosition, LogicalSize, Monitor, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow,
    Window, WindowEvent,
};

pub const WINDOW_STATE_FILE_NAME: &str = "window-state.json";
const STATE_VERSION: u32 = 1;
const MIN_WIDTH: f64 = 900.0;
const MIN_HEIGHT: f64 = 600.0;
const MAX_COORDINATE: f64 = 100_000.0;

/// Minimal window operations shared by `Window` and `WebviewWindow` so the
/// tracker can run from both setup (`WebviewWindow`) and window event handlers
/// (`Window`).
pub(crate) trait WindowHandle {
    fn scale_factor(&self) -> tauri::Result<f64>;
    fn outer_position(&self) -> tauri::Result<PhysicalPosition<i32>>;
    fn inner_size(&self) -> tauri::Result<PhysicalSize<u32>>;
    fn is_maximized(&self) -> tauri::Result<bool>;
    fn is_fullscreen(&self) -> tauri::Result<bool>;
    fn is_minimized(&self) -> tauri::Result<bool>;
    fn primary_monitor(&self) -> tauri::Result<Option<Monitor>>;
    fn available_monitors(&self) -> tauri::Result<Vec<Monitor>>;
    fn set_logical_position(&self, x: f64, y: f64) -> tauri::Result<()>;
    fn set_logical_size(&self, width: f64, height: f64) -> tauri::Result<()>;
    fn maximize(&self) -> tauri::Result<()>;
}

macro_rules! impl_window_handle {
    ($ty:ident) => {
        impl<R: Runtime> WindowHandle for $ty<R> {
            fn scale_factor(&self) -> tauri::Result<f64> {
                $ty::scale_factor(self)
            }
            fn outer_position(&self) -> tauri::Result<PhysicalPosition<i32>> {
                $ty::outer_position(self)
            }
            fn inner_size(&self) -> tauri::Result<PhysicalSize<u32>> {
                $ty::inner_size(self)
            }
            fn is_maximized(&self) -> tauri::Result<bool> {
                $ty::is_maximized(self)
            }
            fn is_fullscreen(&self) -> tauri::Result<bool> {
                $ty::is_fullscreen(self)
            }
            fn is_minimized(&self) -> tauri::Result<bool> {
                $ty::is_minimized(self)
            }
            fn primary_monitor(&self) -> tauri::Result<Option<Monitor>> {
                $ty::primary_monitor(self)
            }
            fn available_monitors(&self) -> tauri::Result<Vec<Monitor>> {
                $ty::available_monitors(self)
            }
            fn set_logical_position(&self, x: f64, y: f64) -> tauri::Result<()> {
                $ty::set_position(self, LogicalPosition::new(x, y))
            }
            fn set_logical_size(&self, width: f64, height: f64) -> tauri::Result<()> {
                $ty::set_size(self, LogicalSize::new(width, height))
            }
            fn maximize(&self) -> tauri::Result<()> {
                $ty::maximize(self)
            }
        }
    };
}

impl_window_handle!(Window);
impl_window_handle!(WebviewWindow);

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Geometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedWindowState {
    #[serde(default = "default_version")]
    version: u32,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    #[serde(default)]
    maximized: bool,
}

fn default_version() -> u32 {
    STATE_VERSION
}

fn is_finite_in_range(value: f64) -> bool {
    value.is_finite() && value.abs() <= MAX_COORDINATE
}

fn geometry_is_valid(geometry: &Geometry) -> bool {
    is_finite_in_range(geometry.x)
        && is_finite_in_range(geometry.y)
        && geometry.width.is_finite()
        && geometry.height.is_finite()
        && geometry.width >= 1.0
        && geometry.width <= MAX_COORDINATE
        && geometry.height >= 1.0
        && geometry.height <= MAX_COORDINATE
}

fn state_is_valid(state: &SavedWindowState) -> bool {
    state.version == STATE_VERSION
        && geometry_is_valid(&Geometry {
            x: state.x,
            y: state.y,
            width: state.width,
            height: state.height,
        })
}

fn intersection_area(left: &Geometry, right: &Geometry) -> f64 {
    let x1 = left.x.max(right.x);
    let y1 = left.y.max(right.y);
    let x2 = (left.x + left.width).min(right.x + right.width);
    let y2 = (left.y + left.height).min(right.y + right.height);
    if x2 <= x1 || y2 <= y1 {
        return 0.0;
    }
    (x2 - x1) * (y2 - y1)
}

fn clamp_to_monitor(desired: &Geometry, monitor: &Geometry) -> Geometry {
    let width = desired.width.max(MIN_WIDTH).min(monitor.width).max(1.0);
    let height = desired.height.max(MIN_HEIGHT).min(monitor.height).max(1.0);
    let min_x = monitor.x;
    let max_x = (monitor.x + monitor.width - width).max(min_x);
    let min_y = monitor.y;
    let max_y = (monitor.y + monitor.height - height).max(min_y);
    Geometry {
        x: desired.x.clamp(min_x, max_x),
        y: desired.y.clamp(min_y, max_y),
        width,
        height,
    }
}

fn center_on_monitor(desired: &Geometry, monitor: &Geometry) -> Geometry {
    let width = desired.width.max(MIN_WIDTH).min(monitor.width).max(1.0);
    let height = desired.height.max(MIN_HEIGHT).min(monitor.height).max(1.0);
    Geometry {
        x: monitor.x + ((monitor.width - width) / 2.0).max(0.0),
        y: monitor.y + ((monitor.height - height) / 2.0).max(0.0),
        width,
        height,
    }
}

/// Resolves saved geometry against the currently connected monitor work areas
/// (logical coordinates). If the saved monitor was disconnected, the window is
/// centered on the first (primary) monitor instead of being placed off-screen.
/// When `monitors` is empty the saved geometry is simply sized to the minimums.
pub fn resolve_geometry(desired: &Geometry, monitors: &[Geometry]) -> Geometry {
    if monitors.is_empty() {
        return Geometry {
            x: desired.x,
            y: desired.y,
            width: desired.width.max(MIN_WIDTH),
            height: desired.height.max(MIN_HEIGHT),
        };
    }

    let mut best: Option<(usize, f64)> = None;
    for (index, monitor) in monitors.iter().enumerate() {
        let overlap = intersection_area(desired, monitor);
        if overlap > 0.0 && best.is_none_or(|(_, best_overlap)| overlap > best_overlap) {
            best = Some((index, overlap));
        }
    }

    match best {
        Some((index, _)) => clamp_to_monitor(desired, &monitors[index]),
        None => center_on_monitor(desired, &monitors[0]),
    }
}

fn monitor_work_area(monitor: &Monitor) -> Option<Geometry> {
    let scale = monitor.scale_factor();
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let work_area = monitor.work_area();
    let geometry = Geometry {
        x: f64::from(work_area.position.x) / scale,
        y: f64::from(work_area.position.y) / scale,
        width: f64::from(work_area.size.width) / scale,
        height: f64::from(work_area.size.height) / scale,
    };
    geometry_is_valid(&geometry).then_some(geometry)
}

fn monitor_work_areas<W: WindowHandle>(window: &W) -> Vec<Geometry> {
    let mut areas = Vec::new();
    if let Ok(Some(primary)) = window.primary_monitor() {
        if let Some(area) = monitor_work_area(&primary) {
            areas.push(area);
        }
    }
    if let Ok(monitors) = window.available_monitors() {
        for monitor in monitors {
            if let Some(area) = monitor_work_area(&monitor) {
                let duplicate = areas.iter().any(|existing| {
                    (existing.x - area.x).abs() < 1.0
                        && (existing.y - area.y).abs() < 1.0
                        && (existing.width - area.width).abs() < 1.0
                        && (existing.height - area.height).abs() < 1.0
                });
                if !duplicate {
                    areas.push(area);
                }
            }
        }
    }
    areas
}

fn read_window_geometry<W: WindowHandle>(window: &W, scale: f64) -> Option<Geometry> {
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    let geometry = Geometry {
        x: f64::from(position.x) / scale,
        y: f64::from(position.y) / scale,
        width: f64::from(size.width) / scale,
        height: f64::from(size.height) / scale,
    };
    geometry_is_valid(&geometry).then_some(geometry)
}

fn load_window_state(path: &Path) -> Option<SavedWindowState> {
    let bytes = fs::read(path).ok()?;
    let state: SavedWindowState = serde_json::from_slice(&bytes).ok()?;
    state_is_valid(&state).then_some(state)
}

fn persist_window_state(path: &Path, state: &SavedWindowState) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let json = serde_json::to_vec_pretty(state)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let temp_path = path.with_extension("json.tmp");
    fs::write(&temp_path, json)?;
    if let Err(error) = fs::rename(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    Ok(())
}

struct TrackerInner {
    geometry: Geometry,
    scale_factor: f64,
    maximized: bool,
    restoring: bool,
}

/// Tracks the main window's last normal (unmaximized) geometry in memory and
/// persists it when the window closes or the app exits.
pub struct WindowStateTracker {
    path: PathBuf,
    inner: Mutex<TrackerInner>,
}

impl WindowStateTracker {
    pub fn state_path_in(config_dir: &Path) -> PathBuf {
        config_dir.join(WINDOW_STATE_FILE_NAME)
    }

    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            inner: Mutex::new(TrackerInner {
                geometry: Geometry {
                    x: 0.0,
                    y: 0.0,
                    width: 1280.0,
                    height: 800.0,
                },
                scale_factor: 1.0,
                maximized: false,
                restoring: true,
            }),
        }
    }

    /// Restores saved state onto the main window, clamping geometry to the
    /// available monitor work areas. Must be called after the window exists.
    pub fn restore<W: WindowHandle>(&self, window: &W) {
        let scale = window.scale_factor().unwrap_or(1.0);
        let valid_scale = scale.is_finite() && scale > 0.0;
        let scale = if valid_scale { scale } else { 1.0 };
        let monitors = monitor_work_areas(window);
        let saved = load_window_state(&self.path);

        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(saved) = saved {
            let desired = Geometry {
                x: saved.x,
                y: saved.y,
                width: saved.width,
                height: saved.height,
            };
            let resolved = resolve_geometry(&desired, &monitors);
            inner.geometry = resolved;
            inner.scale_factor = scale;
            inner.maximized = saved.maximized;
            inner.restoring = true;
            let _ = window.set_logical_position(resolved.x, resolved.y);
            let _ = window.set_logical_size(resolved.width, resolved.height);
            if saved.maximized {
                let _ = window.maximize();
            }
        } else if let Some(current) = read_window_geometry(window, scale) {
            inner.geometry = current;
            inner.scale_factor = scale;
            inner.maximized = window.is_maximized().unwrap_or(false);
        }
        inner.restoring = false;
    }

    pub fn handle_window_event<W: WindowHandle>(&self, window: &W, event: &WindowEvent) {
        match event {
            WindowEvent::Moved(position) => {
                let maximized = window.is_maximized().unwrap_or(false);
                let fullscreen = window.is_fullscreen().unwrap_or(false);
                let scale = window.scale_factor().unwrap_or(1.0);
                if !scale.is_finite() || scale <= 0.0 {
                    return;
                }
                let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
                inner.maximized = maximized;
                if inner.restoring || maximized || fullscreen {
                    return;
                }
                inner.geometry.x = f64::from(position.x) / scale;
                inner.geometry.y = f64::from(position.y) / scale;
                inner.scale_factor = scale;
            }
            WindowEvent::Resized(size) => {
                let maximized = window.is_maximized().unwrap_or(false);
                let fullscreen = window.is_fullscreen().unwrap_or(false);
                let minimized = window.is_minimized().unwrap_or(false);
                let scale = window.scale_factor().unwrap_or(1.0);
                if !scale.is_finite() || scale <= 0.0 {
                    return;
                }
                let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
                inner.maximized = maximized;
                if inner.restoring || maximized || fullscreen || minimized {
                    return;
                }
                inner.geometry.width = f64::from(size.width) / scale;
                inner.geometry.height = f64::from(size.height) / scale;
                inner.scale_factor = scale;
            }
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                if scale_factor.is_finite() && *scale_factor > 0.0 {
                    let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
                    inner.scale_factor = *scale_factor;
                }
            }
            WindowEvent::CloseRequested { .. } => {
                self.save(window);
            }
            _ => {}
        }
    }

    /// Captures the current geometry/maximized state and writes it to disk.
    /// Geometry is only updated from the live window while unmaximized so the
    /// last normal bounds survive a maximized session.
    pub fn save<W: WindowHandle>(&self, window: &W) {
        let maximized =
            window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false);
        let scale = window.scale_factor().unwrap_or(1.0);
        let live_geometry = if maximized {
            None
        } else {
            read_window_geometry(window, scale)
        };

        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        inner.maximized = maximized;
        if let Some(geometry) = live_geometry {
            inner.geometry = geometry;
            inner.scale_factor = scale;
        }
        let state = SavedWindowState {
            version: STATE_VERSION,
            x: inner.geometry.x,
            y: inner.geometry.y,
            width: inner.geometry.width.max(MIN_WIDTH),
            height: inner.geometry.height.max(MIN_HEIGHT),
            maximized,
        };
        drop(inner);

        if let Err(error) = persist_window_state(&self.path, &state) {
            eprintln!(
                "dbloon: failed to save window state to '{}': {error}",
                self.path.display()
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(x: f64, y: f64, width: f64, height: f64) -> Geometry {
        Geometry {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn valid_geometry_is_preserved_on_connected_monitor() {
        let primary = monitor(0.0, 0.0, 1440.0, 875.0);
        let desired = Geometry {
            x: 120.0,
            y: 80.0,
            width: 1100.0,
            height: 700.0,
        };
        assert_eq!(resolve_geometry(&desired, &[primary]), desired);
    }

    #[test]
    fn disconnected_monitor_geometry_is_recentered_on_primary() {
        let primary = monitor(0.0, 0.0, 1440.0, 875.0);
        let desired = Geometry {
            x: 2200.0,
            y: 100.0,
            width: 1000.0,
            height: 700.0,
        };
        let resolved = resolve_geometry(&desired, &[primary]);
        assert_eq!(resolved.width, 1000.0);
        assert_eq!(resolved.height, 700.0);
        assert_eq!(resolved.x, 220.0);
        assert_eq!(resolved.y, 87.5);
        assert!(resolved.x >= primary.x);
        assert!(resolved.x + resolved.width <= primary.x + primary.width);
        assert!(resolved.y >= primary.y);
        assert!(resolved.y + resolved.height <= primary.y + primary.height);
    }

    #[test]
    fn oversized_window_is_clamped_to_selected_monitor_and_minimums_applied() {
        let primary = monitor(0.0, 0.0, 1440.0, 875.0);
        let desired = Geometry {
            x: -400.0,
            y: -300.0,
            width: 2000.0,
            height: 400.0,
        };
        let resolved = resolve_geometry(&desired, &[primary]);
        assert_eq!(resolved.width, 1440.0);
        assert_eq!(resolved.height, 600.0);
        assert_eq!(resolved.x, 0.0);
        assert_eq!(resolved.y, 0.0);
    }

    #[test]
    fn partially_visible_window_is_clamped_to_the_best_monitor() {
        let primary = monitor(0.0, 0.0, 1440.0, 875.0);
        let secondary = monitor(1440.0, 0.0, 1920.0, 1055.0);
        let desired = Geometry {
            x: 1360.0,
            y: 100.0,
            width: 1000.0,
            height: 700.0,
        };
        let resolved = resolve_geometry(&desired, &[primary, secondary]);
        assert_eq!(resolved.x, 1440.0);
        assert_eq!(resolved.width, 1000.0);
    }

    #[test]
    fn empty_monitor_list_falls_back_to_minimum_size() {
        let desired = Geometry {
            x: 50.0,
            y: 60.0,
            width: 300.0,
            height: 200.0,
        };
        let resolved = resolve_geometry(&desired, &[]);
        assert_eq!(
            resolved,
            Geometry {
                x: 50.0,
                y: 60.0,
                width: 900.0,
                height: 600.0,
            }
        );
    }

    #[test]
    fn state_round_trips_through_disk_and_rejects_corrupt_files() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join(WINDOW_STATE_FILE_NAME);
        let state = SavedWindowState {
            version: STATE_VERSION,
            x: 120.0,
            y: 80.5,
            width: 1280.0,
            height: 800.0,
            maximized: true,
        };
        persist_window_state(&path, &state).expect("persist");
        assert_eq!(load_window_state(&path), Some(state));

        fs::write(&path, b"not json").expect("corrupt");
        assert_eq!(load_window_state(&path), None);

        fs::write(
            &path,
            br#"{"version":1,"x":0,"y":0,"width":-5,"height":800,"maximized":false}"#,
        )
        .expect("invalid dimensions");
        assert_eq!(load_window_state(&path), None);
    }
}
