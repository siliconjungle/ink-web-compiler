//! Mounted refs retain object identity across updates. Layout, text and
//! form-control values come from the native document. A method holds no
//! borrowed node across an application callback.
use crate::{Cx, Result, V};
use blitz_dom::{BaseDocument, NodeId};
use std::cell::RefCell;

pub(crate) struct ElementRef {
    pub(crate) object: V,
    bounds: V,
    attributes: RefCell<Vec<String>>,
}

impl ElementRef {
    pub(crate) fn new(cx: &Cx) -> Result<Self> {
        let object = cx.object(&[]);
        let bounds = cx.binding();
        let measure = cx.function(
            "getBoundingClientRect",
            |cx, env, _, _| cx.spread(cx.object(&[]), cx.read(env[0]), &[]),
            &[bounds],
        );
        cx.set(object, "getBoundingClientRect", measure)?;
        for (name, enabled) in [("focus", true), ("blur", false)] {
            let method = cx.function(
                name,
                |cx, env, _, _| {
                    if cx.truth(cx.get(env[0], "isConnected")?) {
                        cx.focus_request.set(Some((env[0], cx.truth(env[1]))));
                    }
                    Ok(V::Undefined)
                },
                &[object, V::Bool(enabled)],
            );
            cx.set(object, name, method)?;
        }
        cx.set(object, "isConnected", V::Bool(true))?;
        Ok(Self {
            object,
            bounds,
            attributes: RefCell::new(Vec::new()),
        })
    }
    pub(crate) fn roots(&self, roots: &mut Vec<V>) {
        roots.extend([self.object, self.bounds]);
    }

    pub(crate) fn sync(&self, cx: &Cx, dom: &BaseDocument, id: NodeId) -> Result<V> {
        let snapshot = cx.target(dom, id);
        let fields = cx.entries(snapshot);
        let mut previous = self.attributes.borrow_mut();
        for key in previous.drain(..) {
            cx.delete(self.object, &key)?;
        }
        for (key, value) in fields {
            if matches!(
                key.as_str(),
                "focus" | "blur" | "getBoundingClientRect" | "isConnected"
            ) {
                continue;
            }
            cx.set(self.object, &key, value)?;
            previous.push(key);
        }
        if let Some(node) = dom.get_node(id) {
            cx.set(self.object, "textContent", cx.string(node.text_content()))?;
        }
        let (x, y, width, height) = dom
            .get_client_bounding_rect(id)
            .map(|r| (r.x, r.y, r.width, r.height))
            .unwrap_or_default();
        self.set_box(cx, x, y, width, height)?;
        Ok(self.object)
    }

    fn set_box(&self, cx: &Cx, x: f64, y: f64, width: f64, height: f64) -> Result<()> {
        let rect = cx.object(&[
            ("x", V::Num(x)),
            ("y", V::Num(y)),
            ("left", V::Num(x)),
            ("top", V::Num(y)),
            ("width", V::Num(width)),
            ("height", V::Num(height)),
            ("right", V::Num(x + width)),
            ("bottom", V::Num(y + height)),
        ]);
        cx.write(self.bounds, rect);
        cx.set(self.object, "offsetWidth", V::Num(width.round()))?;
        cx.set(self.object, "offsetHeight", V::Num(height.round()))?;
        Ok(())
    }
    pub(crate) fn disconnect(self, cx: &Cx) -> Result<()> {
        cx.set(self.object, "isConnected", V::Bool(false))?;
        self.set_box(cx, 0., 0., 0., 0.)
    }
}
