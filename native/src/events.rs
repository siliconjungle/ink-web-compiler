use crate::{Cx, Result, V, tree::Tree};
use blitz_dom::{BaseDocument, Document, EventHandler, NodeId, local_name};
use blitz_traits::events::{
    BlitzWheelDelta, DomEvent, DomEventData as Event, EventDispatchSource, EventState,
};
use keyboard_types::{Key, Modifiers, NamedKey};

pub(crate) struct Dispatch<'a> {
    pub cx: &'a Cx,
    pub tree: &'a Tree,
    pub error: &'a mut Option<String>,
    pub space_down: &'a mut Option<NodeId>,
}

impl Cx {
    pub(crate) fn target(&self, doc: &BaseDocument, id: NodeId) -> V {
        let Some(element) = doc.get_node(id).and_then(|n| n.element_data()) else {
            return V::Null;
        };
        let value = if let Some(input) = element.text_input_data() {
            self.string(input.editor.raw_text().to_string())
        } else {
            self.string(element.attr(local_name!("value")).unwrap_or_default())
        };
        let checked = element
            .checkbox_input_checked()
            .unwrap_or_else(|| element.has_attr(local_name!("checked")));
        let target = self.object(&[
            ("value", value),
            ("checked", V::Bool(checked)),
            (
                "tagName",
                self.string(element.name.local.to_ascii_uppercase().to_string()),
            ),
        ]);
        let dataset = self.object(&[]);
        for a in element.attrs() {
            let key: &str = a.name.local.as_ref();
            if let Some(data) = key.strip_prefix("data-") {
                let mut capital = false;
                let camel = data
                    .chars()
                    .filter_map(|c| {
                        if c == '-' {
                            capital = true;
                            None
                        } else if capital {
                            capital = false;
                            Some(c.to_ascii_uppercase())
                        } else {
                            Some(c)
                        }
                    })
                    .collect::<String>();
                let _ = self.set(dataset, &camel, self.string(&a.value));
            } else if key != "checked" && key != "value" {
                let _ = self.set(
                    target,
                    if key == "class" { "className" } else { key },
                    self.string(&a.value),
                );
            }
        }
        if element.name.local == local_name!("img") {
            let source = element.attr(local_name!("src")).unwrap_or_default();
            let _ = self.set(target, "currentSrc", self.string(source));
            let size = match element.image_data() {
                Some(blitz_dom::node::ImageData::Raster(image)) => {
                    (image.width as f64, image.height as f64)
                }
                Some(blitz_dom::node::ImageData::Svg(image)) => {
                    let (w, h) = image.intrinsic_size();
                    (w as f64, h as f64)
                }
                _ => (0., 0.),
            };
            let _ = self.set(target, "naturalWidth", V::Num(size.0.floor()));
            let _ = self.set(target, "naturalHeight", V::Num(size.1.floor()));
        }
        let _ = self.set(target, "dataset", dataset);
        target
    }
}

impl Dispatch<'_> {
    fn deliver(
        &self,
        chain: &[NodeId],
        event: &DomEvent,
        doc: &BaseDocument,
        state: &mut EventState,
    ) -> Result<()> {
        let cx = self.cx;
        let name = event.name();
        let text_input = doc
            .get_node(event.target)
            .and_then(|n| n.element_data())
            .and_then(|el| el.text_input_data())
            .is_some();
        // React's change event is fired on each edit. The DOM also sends
        // change on blur, which must not deliver the same edit twice.
        if name == "change" && text_input {
            return Ok(());
        }
        let alias = (name == "input" && text_input).then_some("change");
        let keys = [Some(name), alias];
        if !chain.iter().any(|id| {
            self.tree.listeners.get(id).is_some_and(|map| {
                keys.iter()
                    .flatten()
                    .any(|key| map.contains_key(*key) || map.contains_key(&format!("{key}capture")))
            })
        }) {
            return Ok(());
        }
        let target = self.tree.event_target(cx, doc, event.target)?;
        let occurred = cx.object(&[
            ("target", target),
            ("type", cx.string(name)),
            ("bubbles", V::Bool(event.bubbles)),
            ("cancelable", V::Bool(event.cancelable)),
            ("defaultPrevented", V::Bool(false)),
            ("propagationStopped", V::Bool(false)),
            (
                "timeStamp",
                V::Num(event.timestamp.since_origin().as_secs_f64() * 1000.),
            ),
            ("isTrusted", V::Bool(event.is_trusted())),
        ]);
        for (method, flag) in [
            ("preventDefault", "defaultPrevented"),
            ("stopPropagation", "propagationStopped"),
        ] {
            cx.set(
                occurred,
                method,
                cx.function(
                    method,
                    |cx, env, _, _| {
                        cx.set(env[0], &cx.text(env[1]), V::Bool(true))?;
                        Ok(V::Undefined)
                    },
                    &[occurred, V::Lit(flag)],
                ),
            )?;
        }
        for (method, flag) in [
            ("isDefaultPrevented", "defaultPrevented"),
            ("isPropagationStopped", "propagationStopped"),
        ] {
            cx.set(
                occurred,
                method,
                cx.function(
                    method,
                    |cx, env, _, _| cx.get(env[0], &cx.text(env[1])),
                    &[occurred, V::Lit(flag)],
                ),
            )?;
        }
        let modifiers = |mods: Modifiers| -> Result<()> {
            for (key, mask) in [
                ("shiftKey", Modifiers::SHIFT),
                ("ctrlKey", Modifiers::CONTROL),
                ("metaKey", Modifiers::META),
                ("altKey", Modifiers::ALT),
            ] {
                cx.set(occurred, key, V::Bool(mods.contains(mask)))?;
            }
            Ok(())
        };
        match &event.data {
            Event::KeyDown(k) | Event::KeyUp(k) | Event::KeyPress(k) => {
                cx.set(occurred, "key", cx.string(k.key.to_string()))?;
                cx.set(occurred, "code", cx.string(k.code.to_string()))?;
                cx.set(occurred, "repeat", V::Bool(k.is_auto_repeating))?;
                cx.set(occurred, "isComposing", V::Bool(k.is_composing))?;
                modifiers(k.modifiers)?;
            }
            Event::PointerCancel(p)
            | Event::PointerOver(p)
            | Event::PointerOut(p)
            | Event::GotPointerCapture(p)
            | Event::LostPointerCapture(p)
            | Event::ContextMenu(p)
            | Event::AuxClick(p)
            | Event::Click(p)
            | Event::DoubleClick(p)
            | Event::PointerMove(p)
            | Event::PointerDown(p)
            | Event::PointerUp(p)
            | Event::MouseMove(p)
            | Event::MouseDown(p)
            | Event::MouseUp(p)
            | Event::MouseEnter(p)
            | Event::MouseLeave(p)
            | Event::PointerEnter(p)
            | Event::PointerLeave(p)
            | Event::MouseOut(p)
            | Event::MouseOver(p) => {
                modifiers(p.mods)?;
                cx.set(occurred, "button", V::Num(f64::from(p.button as u8)))?;
                cx.set(occurred, "buttons", V::Num(f64::from(p.buttons.bits())))?;
                cx.set(occurred, "pointerId", V::Num(f64::from(p.id.as_i32())))?;
                cx.set(
                    occurred,
                    "pointerType",
                    V::Lit(if p.is_mouse() {
                        "mouse"
                    } else if p.is_pen() {
                        "pen"
                    } else {
                        "touch"
                    }),
                )?;
                cx.set(occurred, "isPrimary", V::Bool(p.is_primary))?;
                for (key, number) in [
                    ("clientX", p.coords.client_x),
                    ("clientY", p.coords.client_y),
                    ("pageX", p.coords.page_x),
                    ("pageY", p.coords.page_y),
                    ("screenX", p.coords.screen_x),
                    ("screenY", p.coords.screen_y),
                ] {
                    cx.set(occurred, key, V::Num(f64::from(number)))?;
                }
            }
            Event::Wheel(p) => {
                let (x, y, mode) = match p.delta {
                    BlitzWheelDelta::Lines(x, y) => (x, y, 1.),
                    BlitzWheelDelta::Pixels(x, y) => (x, y, 0.),
                };
                modifiers(p.mods)?;
                for (key, value) in [
                    ("deltaMode", mode),
                    ("deltaX", -x),
                    ("deltaY", -y),
                    ("deltaZ", 0.),
                    ("clientX", f64::from(p.coords.client_x)),
                    ("clientY", f64::from(p.coords.client_y)),
                ] {
                    cx.set(occurred, key, V::Num(value))?;
                }
            }
            Event::AnimationStart(a)
            | Event::AnimationIteration(a)
            | Event::AnimationEnd(a)
            | Event::AnimationCancel(a) => {
                cx.set(occurred, "animationName", cx.string(&a.animation_name))?;
                cx.set(occurred, "elapsedTime", V::Num(f64::from(a.elapsed_time)))?;
                cx.set(occurred, "pseudoElement", cx.string(&a.pseudo_element))?;
            }
            Event::TransitionStart(a)
            | Event::TransitionRun(a)
            | Event::TransitionEnd(a)
            | Event::TransitionCancel(a) => {
                cx.set(occurred, "propertyName", cx.string(&a.property_name))?;
                cx.set(occurred, "elapsedTime", V::Num(f64::from(a.elapsed_time)))?;
                cx.set(occurred, "pseudoElement", cx.string(&a.pseudo_element))?;
            }
            Event::BeforeInput(input) => {
                cx.set(occurred, "inputType", cx.string(input.input_type.as_str()))?;
                cx.set(occurred, "isComposing", V::Bool(input.is_composing))?;
                cx.set(
                    occurred,
                    "data",
                    input
                        .data
                        .as_ref()
                        .map(|s| cx.string(s.as_str()))
                        .unwrap_or(V::Null),
                )?;
            }
            Event::CompositionStart(c) | Event::CompositionUpdate(c) | Event::CompositionEnd(c) => {
                cx.set(occurred, "data", cx.string(c.data.as_str()))?;
            }
            _ => (),
        }
        for key in keys.into_iter().flatten() {
            cx.set(occurred, "type", cx.string(key))?;
            cx.set(occurred, "propagationStopped", V::Bool(false))?;
            let capture = format!("{key}capture");
            for (i, &id) in chain.iter().rev().chain(chain).enumerate() {
                let capturing = i < chain.len();
                if !capturing
                    && !event.bubbles
                    && id != event.target
                    && !matches!(name, "focus" | "blur")
                {
                    continue;
                }
                let Some(handler) = self
                    .tree
                    .listeners
                    .get(&id)
                    .and_then(|map| map.get(if capturing { capture.as_str() } else { key }))
                else {
                    continue;
                };
                cx.set(
                    occurred,
                    "currentTarget",
                    if id == event.target {
                        target
                    } else {
                        self.tree.event_target(cx, doc, id)?
                    },
                )?;
                let phase = if id == event.target {
                    2.
                } else if capturing {
                    1.
                } else {
                    3.
                };
                cx.set(occurred, "eventPhase", V::Num(phase))?;
                cx.call(*handler, V::Undefined, &[occurred])?;
                if cx.truth(cx.get(occurred, "defaultPrevented")?) {
                    state.prevent_default()
                }
                if cx.truth(cx.get(occurred, "propagationStopped")?) {
                    state.stop_propagation();
                    break;
                }
            }
        }
        cx.set(occurred, "currentTarget", V::Null)?;
        cx.set(occurred, "eventPhase", V::Num(0.))?;
        if cx.changed.get() {
            state.request_redraw()
        }
        Ok(())
    }
}
impl EventHandler for Dispatch<'_> {
    fn handle_event(
        &mut self,
        chain: &[NodeId],
        event: &mut DomEvent,
        doc: &mut dyn Document,
        state: &mut EventState,
    ) {
        if self.error.is_some() {
            return;
        }
        if matches!(event.data, Event::Click(_) | Event::DoubleClick(_))
            && chain.iter().any(|id| {
                doc.inner()
                    .get_node(*id)
                    .and_then(|n| n.element_data())
                    .is_some_and(|e| e.can_be_disabled() && e.has_attr(local_name!("disabled")))
            })
        {
            state.prevent_default();
            return;
        }
        if let Err(err) = self.deliver(chain, event, &doc.inner(), state) {
            *self.error = Some(err.to_string());
            return;
        }
        self.activation(event, &mut doc.inner_mut(), state);
    }
}

// Blitz handles focus traversal, text editing and click defaults. Supply the
// keyboard activation step so a real window and deterministic replay agree.
impl Dispatch<'_> {
    fn activation(&mut self, event: &DomEvent, doc: &mut BaseDocument, state: &mut EventState) {
        let (k, down) = match &event.data {
            Event::KeyDown(k) => (k, true),
            Event::KeyUp(k) => (k, false),
            Event::WindowBlur | Event::Blur(_) => {
                *self.space_down = None;
                return;
            }
            _ => return,
        };
        let space = matches!(&k.key,Key::Character(text) if text==" ");
        let release = space && !down && self.space_down.take() == Some(event.target);
        if state.is_cancelled()
            || k.is_composing
            || doc.get_focussed_node_id() != Some(event.target)
        {
            return;
        }
        let Some(node) = doc.get_node(event.target) else {
            return;
        };
        let Some(el) = node.element_data() else {
            return;
        };
        if el.has_attr(local_name!("disabled")) {
            return;
        }
        let tag = el.name.local.as_ref();
        let input = if tag == "input" {
            el.attr(local_name!("type")).unwrap_or("text")
        } else {
            ""
        };
        let button = matches!(tag, "button" | "summary")
            || matches!(input, "button" | "submit" | "reset" | "image");
        if space && (button || matches!(input, "checkbox" | "radio")) {
            if down {
                *self.space_down = Some(event.target);
                return;
            }
            if !release {
                return;
            }
        } else if !(down
            && k.key == Key::Named(NamedKey::Enter)
            && (button || (matches!(tag, "a" | "area") && el.has_attr(local_name!("href")))))
        {
            return;
        }
        let data = node.synthetic_click_event(k.modifiers);
        doc.queue_event(DomEvent::new(
            event.target,
            data,
            EventDispatchSource::UserAgent,
            event.timestamp,
        ));
        state.request_redraw();
    }
}
