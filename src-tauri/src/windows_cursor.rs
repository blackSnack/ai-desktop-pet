//! M0 native follow candidate. Not wired to the app or exposed to the webview.
//! All positions are signed physical desktop pixels. Local CSS coordinates
//! belong to the separate, existing in-window input path.

use std::time::Duration;

#[derive(Clone, Copy, Default)]
pub(crate) struct FollowGate {
    /// Set only by a user-visible toggle, default off and not restored silently.
    pub explicitly_enabled: bool,
    /// Drag, pet reaction, hide transition, monitor change or session suspend.
    pub motion_reserved: bool,
}

impl FollowGate {
    pub(crate) fn permits_sample(self) -> bool {
        self.explicitly_enabled && !self.motion_reserved
    }
}

#[derive(Clone, Copy)]
struct Pixels {
    x: f64,
    y: f64,
}

#[derive(Clone, Copy)]
struct Area {
    left: i32,
    top: i32,
    width: u32,
    height: u32,
}

impl Area {
    fn contains(self, p: Pixels) -> bool {
        let left = f64::from(self.left);
        let top = f64::from(self.top);
        p.x >= left && p.x < left + f64::from(self.width)
            && p.y >= top && p.y < top + f64::from(self.height)
    }
}

struct Snapshot {
    monitor: Area,
    work_area: Area,
    origin: (i32, i32),
    outer_size: (u32, u32),
    monitor_scale: f64,
}

/// Move at a bounded speed with an intentional gap. If the cursor leaves the
/// overlay's monitor, hold rather than teleport across a gap or mixed-DPI seam.
fn next_position(s: Snapshot, cursor: Pixels, elapsed: Duration) -> Option<(i32, i32)> {
    let (width, height) = s.outer_size;
    if width == 0 || height == 0 || !s.monitor.contains(cursor) || elapsed.is_zero()
        || !s.monitor_scale.is_finite() || !(0.5..=8.0).contains(&s.monitor_scale)
        || width > s.work_area.width || height > s.work_area.height
    {
        return None;
    }
    let origin = Pixels { x: f64::from(s.origin.0), y: f64::from(s.origin.1) };
    let center = Pixels { x: origin.x + f64::from(width) / 2.0, y: origin.y + f64::from(height) / 2.0 };
    if !s.monitor.contains(center) {
        return None; // DPI/topology transition. Request a fresh OS snapshot next time.
    }
    let delta = Pixels { x: cursor.x - center.x, y: cursor.y - center.y };
    let distance = delta.x.hypot(delta.y);
    let gap = 48.0 * s.monitor_scale;
    if distance <= gap {
        return None;
    }
    let left = f64::from(s.work_area.left);
    let top = f64::from(s.work_area.top);
    let max_x = left + f64::from(s.work_area.width - width);
    let max_y = top + f64::from(s.work_area.height - height);
    if max_x > f64::from(i32::MAX) || max_y > f64::from(i32::MAX) {
        return None;
    }
    // A monitor/DPI change or manual drag placed the overlay outside the area.
    // Avoid a jump: only the explicit window-move path may reposition it.
    if origin.x < left || origin.x > max_x || origin.y < top || origin.y > max_y {
        return None;
    }
    let track = (distance - gap) / distance;
    let desired = Pixels {
        x: (origin.x + delta.x * track).clamp(left, max_x),
        y: (origin.y + delta.y * track).clamp(top, max_y),
    };
    let dx = desired.x - origin.x;
    let dy = desired.y - origin.y;
    let remaining = dx.hypot(dy);
    if remaining < 1.0 {
        return None;
    }
    let max_step = 180.0 * s.monitor_scale * elapsed.min(Duration::from_millis(80)).as_secs_f64();
    let fraction = (max_step / remaining).min(1.0);
    let result = ((origin.x + dx * fraction).round() as i32, (origin.y + dy * fraction).round() as i32);
    (result != s.origin).then_some(result)
}

#[cfg(target_os = "windows")]
pub(crate) struct FollowMove {
    pub(crate) position: tauri::PhysicalPosition<i32>,
    pub(crate) facing: i8,
}

/// A single snapshot for an explicitly enabled, visible dedicated pet window.
/// The owning native coordinator applies at most one returned move, without
/// focusing the window, and re-checks enablement/generation before doing so.
/// Never persist, emit, or send cursor coordinates.
#[cfg(target_os = "windows")]
pub(crate) fn sample_follow_window<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    gate: FollowGate,
    elapsed: Duration,
) -> tauri::Result<Option<FollowMove>> {
    if !gate.permits_sample() || window.label() != "pet-overlay"
        || !window.is_visible()? || window.is_minimized()? || window.is_fullscreen()?
    {
        return Ok(None);
    }
    let Some(monitor) = window.current_monitor()? else { return Ok(None); };
    let monitor_pos = monitor.position();
    let monitor_size = monitor.size();
    let work = monitor.work_area();
    let origin = window.outer_position()?;
    let size = window.outer_size()?;
    let sample = window.cursor_position()?;
    let next = next_position(
        Snapshot {
            monitor: Area { left: monitor_pos.x, top: monitor_pos.y,
                width: monitor_size.width, height: monitor_size.height },
            work_area: Area { left: work.position.x, top: work.position.y,
                width: work.size.width, height: work.size.height },
            origin: (origin.x, origin.y),
            outer_size: (size.width, size.height),
            monitor_scale: monitor.scale_factor(),
        },
        Pixels { x: sample.x, y: sample.y },
        elapsed,
    );
    Ok(next.map(|(x, y)| FollowMove {
        position: tauri::PhysicalPosition::new(x, y),
        facing: if x < origin.x { -1 } else if x > origin.x { 1 } else { 0 },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    const TICK: Duration = Duration::from_millis(50);

    fn left_monitor() -> Snapshot {
        Snapshot {
            monitor: Area { left: -1920, top: -60, width: 1920, height: 1080 },
            work_area: Area { left: -1920, top: -60, width: 1920, height: 1040 },
            origin: (-1700, 100),
            outer_size: (200, 150),
            monitor_scale: 1.5,
        }
    }

    #[test]
    fn disabled_and_gesture_owned_cannot_poll() {
        assert!(!FollowGate::default().permits_sample());
        assert!(!FollowGate { explicitly_enabled: true, motion_reserved: true }.permits_sample());
        assert!(FollowGate { explicitly_enabled: true, motion_reserved: false }.permits_sample());
    }

    #[test]
    fn negative_origin_and_dpi_scale_once() {
        let cursor = Pixels { x: -1100.0, y: 175.0 };
        assert_eq!(next_position(left_monitor(), cursor, TICK), Some((-1687, 100)));
        let mut s = left_monitor();
        s.monitor_scale = 1.0;
        assert_eq!(next_position(s, cursor, TICK), Some((-1691, 100)));
    }

    #[test]
    fn other_monitor_gap_and_nan_hold() {
        for cursor in [Pixels { x: 10.0, y: 150.0 }, Pixels { x: -100.0, y: -70.0 },
            Pixels { x: f64::NAN, y: 150.0 }]
        {
            assert!(next_position(left_monitor(), cursor, TICK).is_none());
        }
    }

    #[test]
    fn side_and_reserved_taskbar_are_never_crossed() {
        let mut s = left_monitor();
        s.origin = (-201, 829);
        let next = next_position(s, Pixels { x: -1.0, y: 1019.0 }, TICK).unwrap();
        assert_eq!(next, (-200, 830));
        let mut s = left_monitor();
        s.origin = (-1500, 830);
        assert!(next_position(s, Pixels { x: -1400.0, y: 1019.0 }, TICK).is_none());
    }

    #[test]
    fn long_delay_is_bounded_and_invalid_geometry_holds() {
        assert_eq!(next_position(left_monitor(), Pixels { x: -1000.0, y: 175.0 },
            Duration::from_secs(3)), Some((-1678, 100)));
        let mut s = left_monitor();
        s.origin = (-10, 100); // crosses onto another display before DPI data settles
        assert!(next_position(s, Pixels { x: -300.0, y: 150.0 }, TICK).is_none());
        let mut s = left_monitor();
        s.outer_size.0 = 0;
        assert!(next_position(s, Pixels { x: -300.0, y: 150.0 }, TICK).is_none());
    }
}
