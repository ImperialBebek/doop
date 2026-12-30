//! Touchpad pinch on Linux. Under X11, Chromium before 160 never asks the X
//! server for pinch gestures, so pinching over the page does nothing. This asks
//! for them on the browser's window and replays each step on the page as the
//! Ctrl+wheel event Chromium makes of a pinch on the other systems.
//!
//! Delete this once the app is on Chromium 160, which handles them itself.
use std::error::Error;

use cef::{ImplBrowser, ImplBrowserHost};
use tauri::WebviewWindow;
use x11rb::connection::Connection;
use x11rb::protocol::xinput::{
    ConnectionExt, Device, EventMask, XIEventMask, GESTURE_PINCH_BEGIN_EVENT,
    GESTURE_PINCH_END_EVENT, GESTURE_PINCH_UPDATE_EVENT,
};
use x11rb::protocol::Event;

type Page = WebviewWindow<crate::ShellRuntime>;

pub fn hear(page: &Page) {
    let heard = page.clone();
    let _ = page.with_webview(move |webview| {
        let Some(host) = webview
            .downcast_ref::<tauri_runtime_cef::Webview>()
            .and_then(|webview| webview.browser().host())
        else {
            return;
        };
        let window = host.window_handle() as u32;
        std::thread::spawn(move || {
            if let Err(error) = replay(window, &heard) {
                eprintln!("Touchpad pinch is off: {error}");
            }
        });
    });
}

fn replay(window: u32, page: &Page) -> Result<(), Box<dyn Error>> {
    let (x11, _) = x11rb::connect(None)?;
    // an X server older than XInput 2.4 has no pinches and refuses the mask
    let version = x11.xinput_xi_query_version(2, 4)?.reply()?;
    if (version.major_version, version.minor_version) < (2, 4) {
        return Err("the X server has no touchpad gestures".into());
    }
    // the server takes these three together or not at all
    let pinches = 1u32 << GESTURE_PINCH_BEGIN_EVENT
        | 1 << GESTURE_PINCH_UPDATE_EVENT
        | 1 << GESTURE_PINCH_END_EVENT;
    let mask = EventMask {
        deviceid: Device::ALL_MASTER.into(),
        mask: vec![XIEventMask::from(pinches)],
    };
    x11.xinput_xi_select_events(window, &[mask])?.check()?;

    let mut last = 1.0;
    loop {
        match x11.wait_for_event()? {
            Event::XinputGesturePinchBegin(_) => last = 1.0,
            Event::XinputGesturePinchUpdate(pinch) if pinch.scale > 0 => {
                let scale = fixed(pinch.scale);
                let (x, y) = (fixed(pinch.event_x), fixed(pinch.event_y));
                page.eval(wheel(x, y, wheel_delta(last, scale)))?;
                last = scale;
            }
            _ => {}
        }
    }
}

/// X sends fractions as 16.16 fixed point.
fn fixed(value: i32) -> f64 {
    f64::from(value) / 65536.0
}

/// The wheel turn Chromium gives a pinch step. X counts the scale from the
/// start of the pinch, a wheel event only what changed since the last one.
fn wheel_delta(last: f64, scale: f64) -> f64 {
    -100.0 * (scale / last).ln()
}

/// A Ctrl+wheel at a point of the window, given in the screen's pixels.
fn wheel(x: f64, y: f64, delta: f64) -> String {
    format!(
        "(() => {{
            const clientX = {x} / devicePixelRatio, clientY = {y} / devicePixelRatio
            document.elementFromPoint(clientX, clientY)?.dispatchEvent(new WheelEvent('wheel', {{
                deltaY: {delta}, ctrlKey: true, clientX, clientY, bubbles: true, cancelable: true,
            }}))
        }})()"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The canvas multiplies its zoom by exp(-deltaY / 100) (src/components/Stage.tsx).
    #[test]
    fn the_steps_of_a_pinch_add_up_to_its_scale() {
        for scales in [[1.0, 1.3, 1.7, 2.0], [1.0, 0.8, 1.1, 0.5]] {
            let turned: f64 = scales.windows(2).map(|s| wheel_delta(s[0], s[1])).sum();
            assert!(((-turned / 100.0).exp() - scales[3]).abs() < 1e-9);
        }
    }
}
