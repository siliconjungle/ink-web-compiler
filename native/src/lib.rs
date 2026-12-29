//! Statically compiled views for the Ink web compiler.
//! The host provides layout, text, input and paint. Component functions,
//! event callbacks and document constructors are linked by rustc.
mod alarm;
mod app;
mod builtins;
mod children;
mod classes;
mod collections;
mod events;
mod futures;
mod geometry;
mod hooks;
mod images;
mod methods;
mod mount;
mod promises;
mod refs;
pub mod styles;
mod tree;
mod value;
use anyrender::{AntiAliasing, PaintScene as _, render_to_buffer};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use app::App;
use blitz_dom::{Document, NodeId, util::Color};
use blitz_paint::paint_scene;
use blitz_traits::{
    events::{
        BlitzKeyEvent, BlitzPointerEvent, BlitzPointerId, BlitzWheelDelta, BlitzWheelEvent,
        BlitzWheelPhase, BlitzWheelSource, DomEvent, EventDispatchSource, KeyState,
        MouseEventButton, MouseEventButtons, Point, PointerCoords, PointerDetails, UiEvent,
        UiEventData,
    },
    net::{DataUriNetProvider, NetHandler, NetProvider, Request},
    shell::{ColorScheme, Viewport},
};
use keyboard_types::{Code, Key, Location, Modifiers, NamedKey};
use peniko::{Fill, kurbo::Rect};
use serde::{Deserialize, Serialize};
use std::{error::Error, io::Write};
pub use value::{Code as EntryPoint, Cx, V, arg};

pub type Result<T> = std::result::Result<T, Box<dyn Error>>;

/// CSS pixels plus an independent pixel ratio for the backing surface.
#[derive(Clone, Copy, Debug)]
pub struct Screen {
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub dark: bool,
}

impl Default for Screen {
    fn default() -> Self {
        Self {
            width: 1024,
            height: 768,
            scale: 1.,
            dark: false,
        }
    }
}

impl Screen {
    fn viewport(self) -> Result<Viewport> {
        if !(0.25..=8.).contains(&self.scale) || self.width == 0 || self.height == 0 {
            return Err("Expected positive CSS dimensions and a scale from 0.25 to 8".into());
        }
        let size = |x: u32| (x as f64 * self.scale as f64).round() as u32;
        let (w, h) = (size(self.width), size(self.height));
        if !(1..=16384).contains(&w) || !(1..=16384).contains(&h) || w * h > 32 * 1024 * 1024 {
            return Err("Backing surface must fit within 16384 per axis and 32 megapixels".into());
        }
        let scheme = if self.dark {
            ColorScheme::Dark
        } else {
            ColorScheme::Light
        };
        Ok(Viewport::new(w, h, self.scale, scheme))
    }
}

/// Only resources embedded by the compiler may be requested by a view.
struct Offline;
impl NetProvider for Offline {
    fn fetch(&self, id: usize, request: Request, handler: Box<dyn NetHandler>) {
        if request.url.scheme() == "data" {
            DataUriNetProvider::default().fetch(id, request, handler);
        } else {
            handler.error(
                request.url.to_string(),
                "Ink views require embedded resources".into(),
            );
        }
    }
}

// HTML §15. Keep built-in styling at user-agent origin.
const STYLE_DEFAULTS: &str = r#"@namespace "http://www.w3.org/1999/xhtml";
                button, select, table, input:is([type="button" i], [type="submit" i],
                [type="reset" i], [type="checkbox" i], [type="radio" i],
                [type="search" i], [type="color" i]) { box-sizing: border-box }"#;

pub struct StyleBook {
    pub sheet: styles::Sheet,
    pub inline: Vec<styles::Declarations>,
}

impl Default for StyleBook {
    fn default() -> Self {
        Self {
            sheet: styles::Sheet(Vec::new()),
            inline: Vec::new(),
        }
    }
}

#[derive(Clone, Copy)]
pub struct Program {
    pub title: &'static str,
    pub start: fn(&Cx) -> Result<V>,
    pub styles: fn() -> Result<StyleBook>,
}

/// A reproducible input sequence. Timing is explicit and does not depend on
/// the speed of the machine that renders a frame.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Click { selector: String },
    ClickAt { x: f32, y: f32 },
    Move { x: f32, y: f32 },
    PointerDown { x: f32, y: f32 },
    PointerUp { x: f32, y: f32 },
    Wheel { x: f32, y: f32, dx: f64, dy: f64 },
    Focus { selector: String },
    Blur,
    Paste { text: String },
    Key { key: String },
    KeyDown(KeyInput),
    KeyUp(KeyInput),
    Wait { ms: u64 },
    Resize { width: u32, height: u32 },
}

/// Explicit key transitions for modifiers, repeats and held keys. When a
/// physical code is omitted, use the conventional US keyboard position.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyInput {
    pub key: String,
    pub code: Option<String>,
    pub shift_key: bool,
    pub ctrl_key: bool,
    pub alt_key: bool,
    pub meta_key: bool,
    pub repeat: bool,
}

impl KeyInput {
    fn event(&self, state: KeyState) -> Result<BlitzKeyEvent> {
        let name = if self.key == "Space" { " " } else { &self.key };
        let key: Key = name.parse().map_err(|_| format!("Invalid key {name:?}"))?;
        let code = if let Some(input) = &self.code {
            input
                .parse()
                .map_err(|_| format!("Invalid physical code {input:?}"))?
        } else {
            match name {
                " " => Code::Space,
                k if k.len() == 1 && k.as_bytes()[0].is_ascii_alphabetic() => {
                    format!("Key{}", k.to_ascii_uppercase())
                        .parse()
                        .unwrap_or(Code::Unidentified)
                }
                k if k.len() == 1 && k.as_bytes()[0].is_ascii_digit() => {
                    format!("Digit{k}").parse().unwrap_or(Code::Unidentified)
                }
                _ => name.parse().unwrap_or(Code::Unidentified),
            }
        };
        let mut modifiers = Modifiers::empty();
        for (flag, pressed) in [
            (Modifiers::SHIFT, self.shift_key),
            (Modifiers::CONTROL, self.ctrl_key),
            (Modifiers::ALT, self.alt_key),
            (Modifiers::META, self.meta_key),
        ] {
            modifiers.set(flag, pressed);
        }
        let text = if state.is_pressed() && !self.ctrl_key && !self.meta_key {
            match &key {
                Key::Named(NamedKey::Enter) => Some("\r".into()),
                Key::Character(c) => Some(c.as_str().into()),
                _ => None,
            }
        } else {
            None
        };
        Ok(BlitzKeyEvent {
            key,
            code,
            text,
            state,
            location: Location::Standard,
            modifiers,
            is_auto_repeating: self.repeat && state.is_pressed(),
            is_composing: false,
        })
    }
}

#[derive(Debug, Serialize)]
pub struct Element {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub struct Frame {
    pub width: u32,
    pub height: u32,
    /// Row-major RGBA8 pixels.
    pub rgba: Vec<u8>,
}

impl Frame {
    pub fn write_png(&self, out: impl Write) -> Result<()> {
        let mut encoder = png::Encoder::new(out, self.width, self.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(&self.rgba)?;
        writer.finish()?;
        Ok(())
    }
}

/// Retains component state, layout and input focus between frames.
pub struct View {
    document: App,
    screen: Screen,
    pressed: bool,
}

impl View {
    pub fn new(program: Program, screen: Screen) -> Result<Self> {
        let mut view = Self {
            document: App::new(program, screen, true)?,
            pressed: false,
            screen,
        };
        view.advance(0)?;
        Ok(view)
    }

    pub fn screen(&self) -> Screen {
        self.screen
    }

    /// Advance timers and animation frames in deadline order. Limit the
    /// number of callbacks at the same time as well as the elapsed time.
    pub fn advance(&mut self, ms: u64) -> Result<()> {
        if ms > 60_000 {
            return Err("A single wait cannot exceed 60000 ms".into());
        }
        let doc = &mut self.document;
        let end = doc.cx.now.get().saturating_add(ms);
        for _ in 0..8192 {
            let now = doc.clock_now();
            doc.inner_mut().resolve_frame(now);
            let ran = doc.poll(None);
            doc.check()?;
            doc.inner_mut().resolve_at_frame_time();
            if let Some(next) = doc.cx.next_deadline().filter(|d| *d <= end) {
                doc.cx.now.set(next);
            } else if doc.cx.now.get() < end {
                doc.cx.now.set(end);
            } else if !ran {
                // Style resolution can enqueue data-URI image and font loads.
                doc.inner_mut().resolve_at_frame_time();
                return Ok(());
            }
        }
        Err("The web view exceeded the timer budget for one frame".into())
    }

    pub fn resize(&mut self, screen: Screen) -> Result<()> {
        self.document.inner_mut().set_viewport(screen.viewport()?);
        self.screen = screen;
        self.advance(0)
    }

    pub fn inspect(&self, selector: &str) -> Result<Vec<Element>> {
        let doc = self.document.inner();
        let matches = doc
            .query_selector_all(selector)
            .map_err(|_| format!("Invalid selector {selector:?}"))?;
        Ok(matches
            .into_iter()
            .filter_map(|id| {
                let node = doc.get_node(id)?;
                let r = geometry::bounds(&doc, id)?.client;
                Some(Element {
                    text: node.text_content(),
                    x: r.x,
                    y: r.y,
                    width: r.width,
                    height: r.height,
                })
            })
            .collect())
    }

    fn find(&self, selector: &str) -> Result<NodeId> {
        self.document
            .inner()
            .query_selector(selector)
            .map_err(|_| format!("Invalid selector {selector:?}"))?
            .ok_or_else(|| format!("No element matches {selector:?}").into())
    }

    // Replay coordinates are CSS viewport pixels at any backing scale.
    fn pointer(&self, x: f32, y: f32) -> BlitzPointerEvent {
        let offset = self.document.inner().viewport_scroll();
        BlitzPointerEvent {
            id: BlitzPointerId::MOUSE,
            is_primary: true,
            coords: PointerCoords {
                page_x: x + offset.x as f32,
                page_y: y + offset.y as f32,
                client_x: x,
                client_y: y,
                screen_x: x,
                screen_y: y,
            },
            button: MouseEventButton::Main,
            buttons: if self.pressed {
                MouseEventButtons::from(MouseEventButton::Main)
            } else {
                MouseEventButtons::empty()
            },
            mods: Modifiers::empty(),
            details: PointerDetails::default(),
            element: Point::default(),
            active_pointers: Default::default(),
        }
    }

    pub fn dispatch(&mut self, action: &Action) -> Result<()> {
        match action {
            Action::Wait { ms } => return self.advance(*ms),
            Action::Resize { width, height } => {
                return self.resize(Screen {
                    width: *width,
                    height: *height,
                    ..self.screen
                });
            }
            Action::Move { x, y } => self.ui(UiEventData::PointerMove(self.pointer(*x, *y))),
            Action::PointerDown { x, y } => {
                self.pressed = true;
                self.ui(UiEventData::PointerDown(self.pointer(*x, *y)));
            }
            Action::PointerUp { x, y } => {
                self.pressed = false;
                self.ui(UiEventData::PointerUp(self.pointer(*x, *y)));
            }
            Action::ClickAt { x, y } => {
                self.dispatch(&Action::Move { x: *x, y: *y })?;
                self.dispatch(&Action::PointerDown { x: *x, y: *y })?;
                return self.dispatch(&Action::PointerUp { x: *x, y: *y });
            }
            Action::Wheel { x, y, dx, dy } => {
                self.dispatch(&Action::Move { x: *x, y: *y })?;
                let pointer = self.pointer(*x, *y);
                self.ui(UiEventData::Wheel(BlitzWheelEvent {
                    // Public API follows the DOM convention, positive dy scrolls down.
                    delta: BlitzWheelDelta::Pixels(-*dx, -*dy),
                    phase: BlitzWheelPhase::Moved,
                    source: BlitzWheelSource::Unknown,
                    coords: pointer.coords,
                    buttons: pointer.buttons,
                    mods: pointer.mods,
                    element: pointer.element,
                }));
            }
            Action::Click { selector } => {
                let id = self.find(selector)?;
                let doc = &mut self.document;
                let event = {
                    let inner = doc.inner();
                    let node = inner.get_node(id).ok_or("Click target disappeared")?;
                    DomEvent::new(
                        id,
                        node.synthetic_click_event(Modifiers::empty()),
                        EventDispatchSource::UserAgent,
                        doc.clock_now(),
                    )
                };
                doc.dispatch_dom_event(event);
            }
            Action::Focus { selector } => {
                let id = self.find(selector)?;
                self.document.inner_mut().set_focus_to(id);
            }
            Action::Blur => self.document.inner_mut().clear_focus(),
            Action::Paste { text } => self.ui(UiEventData::Paste(text.clone())),
            Action::Key { key } => {
                let input = KeyInput {
                    key: key.clone(),
                    ..Default::default()
                };
                self.ui(UiEventData::KeyDown(input.event(KeyState::Pressed)?));
                self.ui(UiEventData::KeyUp(input.event(KeyState::Released)?));
            }
            Action::KeyDown(k) => self.ui(UiEventData::KeyDown(k.event(KeyState::Pressed)?)),
            Action::KeyUp(k) => self.ui(UiEventData::KeyUp(k.event(KeyState::Released)?)),
        }
        self.advance(0)
    }

    /// Feed a platform event to the same DOM that supplies the frame.
    pub fn ui(&mut self, data: UiEventData) {
        let now = self.document.clock_now();
        self.document.handle_ui_event(UiEvent::new(data, now));
    }

    pub fn paint(&mut self, transparent: bool) -> Result<Frame> {
        self.advance(0)?;
        let (width, height) = self.screen.viewport()?.window_size;
        let mut doc = self.document.inner_mut();
        let mut rgba = render_to_buffer::<VelloCpuImageRenderer, _>(
            |scene| {
                if !transparent {
                    scene.fill(
                        Fill::NonZero,
                        Default::default(),
                        Color::WHITE,
                        Default::default(),
                        &Rect::new(0., 0., width as f64, height as f64),
                        AntiAliasing::Enabled,
                    );
                }
                paint_scene(scene, &mut doc, 1., width, height, 0, 0);
            },
            width,
            height,
        );
        // Vello writes premultiplied channels. PNG and the embedding API
        // expect unassociated colour, including antialiased edge pixels.
        if transparent {
            for pixel in rgba.as_chunks_mut::<4>().0 {
                let alpha = u32::from(pixel[3]);
                if alpha > 0 && alpha < 255 {
                    for channel in &mut pixel[..3] {
                        *channel = ((u32::from(*channel) * 255 + alpha / 2) / alpha).min(255) as u8;
                    }
                }
            }
        }
        Ok(Frame {
            width,
            height,
            rgba,
        })
    }
}

/// Open an OS window with a real clock and native pointer and keyboard input.
#[cfg(feature = "window")]
pub fn open_window(program: Program, screen: Screen) -> Result<()> {
    use anyrender_vello_cpu::VelloCpuWindowRenderer;
    use blitz_shell::{BlitzApplication, BlitzShellProxy, WindowConfig, create_default_event_loop};
    let event_loop = create_default_event_loop();
    let (proxy, receiver) = BlitzShellProxy::new(event_loop.create_proxy());
    let app = App::new(program, screen, false)?;
    let attributes = winit_core::window::WindowAttributes::default()
        .with_title(program.title)
        .with_surface_size(dpi::LogicalSize::new(screen.width, screen.height))
        .with_theme(screen.dark.then_some(winit_core::window::Theme::Dark));
    let config =
        WindowConfig::with_attributes(Box::new(app), VelloCpuWindowRenderer::new(), attributes);
    let mut shell = BlitzApplication::new(proxy, receiver);
    shell.add_window(config);
    event_loop.run_app(Box::new(shell))?;
    Ok(())
}
