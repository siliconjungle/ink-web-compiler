//! Reconcile native nodes without serializing or reparsing markup. Keyed
//! elements retain editor selection, focus and scroll positions on an update.

use crate::{
    Cx, Result, StyleBook, V, styles,
    value::{Data, InlineStyle},
};
use blitz_dom::{Attribute, BaseDocument, NodeId, QualName, ns};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
struct Node {
    tag: String,
    key: String,
    text: String,
    svg: bool,
    attrs: IndexMap<String, String>,
    handlers: HashMap<String, V>,
    reference: V,
    image: crate::images::Source,
    intrinsic: Option<(f32, f32)>,
    inline: Option<InlineStyle>,
    dynamic: IndexMap<String, String>,
    children: Vec<Node>,
}

#[derive(Default)]
pub(crate) struct Tree {
    roots: Vec<Mounted>,
    inline_scale: Option<f32>,
    pub(crate) listeners: HashMap<NodeId, HashMap<String, V>>,
    refs: HashMap<NodeId, (V, V)>,
    targets: HashMap<NodeId, crate::refs::ElementRef>,
    image_sizes: HashMap<NodeId, (f32, f32)>,
    attach: Vec<(NodeId, V)>,
}
struct Mounted {
    id: NodeId,
    node: Node,
    children: Vec<Mounted>,
}

fn name(tag: &str, svg: bool) -> QualName {
    QualName::new(None, if svg { ns!(svg) } else { ns!(html) }, tag.into())
}
fn attr_name(key: &str) -> QualName {
    if let Some(local) = key.strip_prefix("xlink:") {
        QualName::new(Some("xlink".into()), ns!(xlink), local.into())
    } else if let Some(local) = key.strip_prefix("xml:") {
        QualName::new(Some("xml".into()), ns!(xml), local.into())
    } else {
        QualName::new(None, ns!(), key.into())
    }
}
fn kebab(key: &str) -> String {
    if key.starts_with("--") {
        return key.to_string();
    }
    let mut result =
        if key.starts_with("ms") && key.chars().nth(2).is_some_and(|c| c.is_ascii_uppercase()) {
            String::from("-")
        } else {
            String::new()
        };
    for c in key.chars() {
        if c.is_ascii_uppercase() {
            result.push('-')
        }
        result.push(c.to_ascii_lowercase())
    }
    result
}
fn attr(key: &str, svg: bool) -> String {
    match key {
        "className" => "class".to_string(),
        "htmlFor" => "for".to_string(),
        "httpEquiv" => "http-equiv".to_string(),
        "acceptCharset" => "accept-charset".to_string(),
        "defaultValue" => "value".to_string(),
        "defaultChecked" => "checked".to_string(),
        "xlinkHref" => "xlink:href".to_string(),
        "xmlSpace" => "xml:space".to_string(),
        "tabIndex" => "tabindex".to_string(),
        _ if !svg => key.to_ascii_lowercase(),
        _ if matches!(
            key,
            "strokeWidth"
                | "strokeLinecap"
                | "strokeLinejoin"
                | "strokeDasharray"
                | "strokeDashoffset"
                | "strokeOpacity"
                | "strokeMiterlimit"
                | "fillRule"
                | "fillOpacity"
                | "clipPath"
                | "clipRule"
                | "stopColor"
                | "stopOpacity"
                | "fontFamily"
                | "fontSize"
                | "fontWeight"
                | "textAnchor"
                | "dominantBaseline"
                | "vectorEffect"
                | "paintOrder"
                | "colorInterpolationFilters"
                | "floodColor"
                | "floodOpacity"
                | "shapeRendering"
                | "markerEnd"
                | "markerStart"
                | "markerMid"
                | "pointerEvents"
        ) =>
        {
            kebab(key)
        }
        _ => key.to_string(),
    }
}
fn dimensionless(name: &str) -> bool {
    name.starts_with("--")
        || matches!(
            name,
            "animation-iteration-count"
                | "aspect-ratio"
                | "border-image-outset"
                | "border-image-slice"
                | "border-image-width"
                | "box-flex"
                | "box-flex-group"
                | "box-ordinal-group"
                | "column-count"
                | "columns"
                | "fill-opacity"
                | "flex"
                | "flex-grow"
                | "flex-positive"
                | "flex-shrink"
                | "flex-negative"
                | "flex-order"
                | "flood-opacity"
                | "font-weight"
                | "grid-area"
                | "grid-row"
                | "grid-column"
                | "grid-row-end"
                | "grid-row-start"
                | "grid-column-end"
                | "grid-column-start"
                | "line-clamp"
                | "-webkit-line-clamp"
                | "line-height"
                | "opacity"
                | "order"
                | "orphans"
                | "scale"
                | "stop-opacity"
                | "stroke-dasharray"
                | "stroke-dashoffset"
                | "stroke-miterlimit"
                | "stroke-opacity"
                | "stroke-width"
                | "tab-size"
                | "widows"
                | "z-index"
                | "zoom"
        )
}

impl Node {
    fn props(&mut self, cx: &Cx, props: V) -> Result<()> {
        for (k, v) in cx.entries(props) {
            if v.nullish() {
                continue;
            }
            match k.as_str() {
                "key"
                | "children"
                | "suppressHydrationWarning"
                | "suppressContentEditableWarning" => continue,
                "ref" => {
                    self.reference = v;
                    continue;
                }
                "style" => {
                    match cx.data(v) {
                        Some(Data::Style(s)) => {
                            self.inline = Some(s);
                            continue;
                        }
                        Some(Data::MixedStyle(decls, pairs)) => {
                            self.inline = Some(InlineStyle::Typed(decls));
                            self.dynamic.extend(pairs);
                            continue;
                        }
                        Some(Data::Object(_)) => (),
                        _ => return Err("A dynamic JSX style must be a property object".into()),
                    }
                    for (prop, val) in cx.entries(v) {
                        if val.nullish() || matches!(val, V::Bool(_)) {
                            continue;
                        }
                        let prop = kebab(&prop);
                        let mut value = cx.text(val);
                        if matches!(val,V::Num(x) if x!=0.) && !dimensionless(&prop) {
                            value.push_str("px")
                        }
                        self.dynamic.insert(prop, value);
                    }
                    continue;
                }
                "dangerouslySetInnerHTML" => {
                    return Err("Dynamic HTML is not allowed in a compiled view".into());
                }
                _ if k.starts_with("on") && k.len() > 2 => {
                    if !cx.is_function(v) {
                        return Err(format!("Expected a function for {k}").into());
                    }
                    let event = k[2..]
                        .to_ascii_lowercase()
                        .replace("doubleclick", "dblclick");
                    self.handlers.insert(event, v);
                    continue;
                }
                _ => (),
            }
            let key = attr(&k, self.svg);
            if matches!(key.as_str(), "srcset" | "media" | "sizes")
                && let Some(Data::ImageHint(_, hint)) = cx.data(v)
            {
                self.image.insert(hint);
            }
            let value = match v {
                V::Bool(b)
                    if !key.starts_with("data-")
                        && !key.starts_with("aria-")
                        && !matches!(
                            key.as_str(),
                            "contenteditable" | "draggable" | "spellcheck" | "value" | "focusable"
                        ) =>
                {
                    if !b {
                        continue;
                    }
                    if key == "checked" {
                        "true".into()
                    } else {
                        String::new()
                    }
                }
                _ => cx.text(v),
            };
            self.attrs.insert(key, value);
        }
        Ok(())
    }
    fn select_images(&mut self, media: &styles::Media, source: Option<crate::images::Source>) {
        if self.tag == "img" {
            let inputs = source.unwrap_or(self.image);
            let fallback = if source.is_some() {
                None
            } else {
                self.attrs.get("src").map(String::as_str)
            };
            if let Some((url, w, h)) = inputs.select(media, fallback) {
                self.attrs.insert("src".into(), url.to_string());
                if w > 0. && h > 0. && w.is_finite() && h.is_finite() {
                    self.intrinsic = Some((w, h));
                    // Apply a width hint only to an otherwise unsized image.
                    // Native CSS sizing overrides a presentational hint.
                    if !self.attrs.contains_key("width") && !self.attrs.contains_key("height") {
                        self.attrs.insert("width".into(), w.to_string());
                    }
                }
            }
        }
        let mut first = None;
        for child in &mut self.children {
            if self.tag == "picture"
                && child.tag == "source"
                && first.is_none()
                && child
                    .image
                    .eligible(media, child.attrs.get("type").map(String::as_str))
            {
                first = Some(child.image);
            }
            child.select_images(media, first);
        }
    }
    fn wrap(tag: &str, children: Vec<Node>) -> Node {
        Node {
            tag: tag.to_string(),
            key: tag.to_string(),
            children,
            ..Default::default()
        }
    }
}

impl Cx {
    fn expand(
        &self,
        input: V,
        parent: &str,
        index: usize,
        svg: bool,
        out: &mut Vec<Node>,
        depth: usize,
    ) -> Result<()> {
        self.tick()?;
        if depth > 128 {
            return Err("Maximum nested component depth exceeded".into());
        }
        if input.nullish() || matches!(input, V::Bool(_)) {
            return Ok(());
        }
        let data = self.data(input);
        let key = if let Some(Data::Element { key: k, .. }) = data
            && !k.nullish()
        {
            let s = self.text(k);
            format!("k{}:{s}", s.len())
        } else {
            index.to_string()
        };
        let path = format!("{parent}/{key}");
        match data {
            Some(Data::Keyed(_) | Data::Cursor(_)) => {
                for (i, child) in self.iter(input)?.enumerate() {
                    self.expand(child, &path, i, svg, out, depth + 1)?
                }
            }
            Some(Data::Array(children)) => {
                for (i, child) in children.into_iter().enumerate() {
                    self.expand(child, &path, i, svg, out, depth + 1)?
                }
            }
            Some(Data::Element { tag, props, .. }) => {
                if tag == V::Null {
                    return self.expand(
                        self.get(props, "children")?,
                        &path,
                        0,
                        svg,
                        out,
                        depth + 1,
                    );
                }
                if let Some(Data::Function { name, .. }) = self.data(tag) {
                    let defaults = self.get(tag, "defaultProps")?;
                    let props = if defaults.nullish() {
                        props
                    } else {
                        let merged = self.spread(self.object(&[]), defaults, &[])?;
                        for (k, v) in self.entries(props) {
                            if !v.missing() {
                                self.set(merged, &k, v)?;
                            }
                        }
                        merged
                    };
                    let component_path = format!("{path}:{name}");
                    self.hooks.borrow_mut().enter(&component_path)?;
                    let val = self.call(tag, V::Undefined, &[props, self.get(props, "ref")?])?;
                    self.hooks.borrow_mut().leave()?;
                    self.expand(val, &component_path, 0, svg, out, depth + 1)?;
                    self.hooks.borrow_mut().finish(component_path);
                    return Ok(());
                }
                if matches!(self.data(tag), Some(Data::Object(_)))
                    && self.get(tag, "Provider")? == tag
                {
                    self.hooks
                        .borrow_mut()
                        .provide(tag, self.get(props, "value")?);
                    self.expand(self.get(props, "children")?, &path, 0, svg, out, depth + 1)?;
                    self.hooks.borrow_mut().pop();
                    return Ok(());
                }
                if !self.is_string(tag) {
                    return Err(format!("Expected a component or tag at {path}").into());
                }
                let mut tag = self.text(tag);
                let svg = tag == "svg" || svg;
                if !svg {
                    tag.make_ascii_lowercase()
                }
                if tag.is_empty()
                    || matches!(
                        tag.as_str(),
                        "script" | "style" | "iframe" | "object" | "embed"
                    )
                {
                    return Err(format!("Cannot mount <{tag}> in a compiled view").into());
                }
                let mut node = Node {
                    tag,
                    key: path.clone(),
                    svg,
                    ..Default::default()
                };
                node.props(self, props)?;
                let child = self.get(props, "children")?;
                self.expand(
                    child,
                    &path,
                    0,
                    svg && node.tag != "foreignObject",
                    &mut node.children,
                    depth + 1,
                )?;
                out.push(node)
            }
            Some(Data::Object(_)) | Some(Data::Function { .. }) | Some(Data::Binding(_)) => {
                return Err("Expected a node or text as a child".into());
            }
            _ => out.push(Node {
                key: path,
                text: self.text(input),
                ..Default::default()
            }),
        }
        Ok(())
    }
}

impl Tree {
    pub(crate) fn owner(&self) -> NodeId {
        self.roots[0].id
    }
    pub(crate) fn roots(&self) -> Vec<V> {
        let mut roots = self
            .refs
            .values()
            .flat_map(|&(reference, cleanup)| [reference, cleanup])
            .collect::<Vec<_>>();
        for target in self.targets.values() {
            target.roots(&mut roots);
        }
        for handlers in self.listeners.values() {
            roots.extend(handlers.values())
        }
        roots
    }
    pub(crate) fn update(
        &mut self,
        cx: &Cx,
        dom: &mut BaseDocument,
        element: V,
        book: &StyleBook,
    ) -> Result<()> {
        let mut fresh = Vec::new();
        cx.hooks.borrow_mut().start();
        cx.expand(element, "", 0, false, &mut fresh, 0)?;
        let media = styles::Media::from_document(dom);
        for node in &mut fresh {
            node.select_images(&media, None);
        }
        let doc = if fresh.len() == 1 && fresh[0].tag == "html" {
            fresh
        } else {
            // Without an explicit mount, components are the body's real
            // children. A synthetic div changes grid placement, selectors
            // such as body > main, and every rule targeting div.
            let children = if let Some(id) = cx.mount_id.get() {
                let mut mount = Node::wrap("div", fresh);
                mount.attrs.insert("id".into(), id.into());
                vec![mount]
            } else {
                fresh
            };
            let body = if children.len() == 1 && children[0].tag == "body" {
                children.into_iter().next().unwrap()
            } else {
                Node::wrap("body", children)
            };
            vec![Node::wrap("html", vec![Node::wrap("head", vec![]), body])]
        };
        let root = dom.root_node().id;
        let old = std::mem::take(&mut self.roots);
        self.roots = self.reconcile(cx, dom, root, old, doc, book)?;
        self.inline_scale = Some(dom.viewport().scale());
        Ok(())
    }
    pub(crate) fn attach_refs(&mut self, cx: &Cx, dom: &mut BaseDocument) -> Result<()> {
        if self.targets.is_empty() && self.attach.is_empty() {
            return Ok(());
        }
        dom.resolve_at_frame_time();
        for &(id, _) in &self.attach {
            if let std::collections::hash_map::Entry::Vacant(slot) = self.targets.entry(id) {
                slot.insert(crate::refs::ElementRef::new(cx)?);
            }
        }
        self.sync_refs(cx, dom)?;
        for (id, reference) in self.attach.drain(..) {
            let cleanup = cx.attach_ref(reference, self.targets[&id].object)?;
            self.refs.insert(id, (reference, cleanup));
        }
        Ok(())
    }
    pub(crate) fn sync_refs(&self, cx: &Cx, dom: &BaseDocument) -> Result<()> {
        for (&id, target) in &self.targets {
            target.sync(cx, dom, id)?;
            self.natural_size(cx, id, target.object)?;
        }
        Ok(())
    }
    fn natural_size(&self, cx: &Cx, id: NodeId, obj: V) -> Result<()> {
        if let Some(&(w, h)) = self.image_sizes.get(&id) {
            cx.set(obj, "naturalWidth", V::Num(f64::from(w.floor())))?;
            cx.set(obj, "naturalHeight", V::Num(f64::from(h.floor())))?;
        }
        Ok(())
    }
    pub(crate) fn event_target(&self, cx: &Cx, dom: &BaseDocument, id: NodeId) -> Result<V> {
        let object = match self.targets.get(&id) {
            Some(target) => target.sync(cx, dom, id)?,
            None => cx.target(dom, id),
        };
        self.natural_size(cx, id, object)?;
        Ok(object)
    }
    pub(crate) fn focus(&self, cx: &Cx, dom: &mut BaseDocument) -> bool {
        let Some((target, focus)) = cx.focus_request.take() else {
            return false;
        };
        let Some((&id, _)) = self.targets.iter().find(|(_, r)| r.object == target) else {
            return false;
        };
        let previous = dom.get_focussed_node_id();
        if focus && previous != Some(id) {
            dom.set_focus_to(id);
        } else if !focus && previous == Some(id) {
            dom.clear_focus();
        }
        previous != dom.get_focussed_node_id()
    }
    fn release(&mut self, cx: &Cx, mounted: &Mounted) -> Result<()> {
        self.listeners.remove(&mounted.id);
        self.image_sizes.remove(&mounted.id);
        if let Some((_, r)) = self.refs.remove(&mounted.id) {
            cx.call(r, V::Undefined, &[])?;
        }
        if let Some(target) = self.targets.remove(&mounted.id) {
            target.disconnect(cx)?;
        }
        for child in &mounted.children {
            self.release(cx, child)?
        }
        Ok(())
    }
    fn reconcile(
        &mut self,
        cx: &Cx,
        dom: &mut BaseDocument,
        parent: NodeId,
        old: Vec<Mounted>,
        fresh: Vec<Node>,
        book: &StyleBook,
    ) -> Result<Vec<Mounted>> {
        let mut remaining = old
            .into_iter()
            .map(|m| (m.node.key.clone(), m))
            .collect::<IndexMap<_, _>>();
        let mut seen = HashSet::new();
        let mut next = Vec::with_capacity(fresh.len());
        let mut cursor = dom.mutate().child_ids(parent).first().copied();
        for mut node in fresh {
            if !seen.insert(node.key.clone()) {
                return Err(format!("Duplicate key {}", node.key).into());
            }
            let reuse = remaining
                .get(&node.key)
                .is_some_and(|m| m.node.tag == node.tag && m.node.svg == node.svg);
            let (id, prev, children) = if reuse {
                let m = remaining.shift_remove(&node.key).unwrap();
                (m.id, Some(m.node), m.children)
            } else {
                let id = if node.tag.is_empty() {
                    dom.mutate().create_text_node(&node.text)
                } else {
                    let attrs = node
                        .attrs
                        .iter()
                        .map(|(k, v)| Attribute {
                            name: attr_name(k),
                            value: v.clone(),
                        })
                        .collect();
                    dom.mutate()
                        .create_element(name(&node.tag, node.svg), attrs)
                };
                (id, None, Vec::new())
            };
            if cursor != Some(id) {
                let mut m = dom.mutate();
                if m.node_has_parent(id) {
                    m.remove_node(id)
                }
                if let Some(anchor) = cursor {
                    m.insert_nodes_before(anchor, &[id])
                } else {
                    m.append_children(parent, &[id])
                }
            }
            cursor = dom.mutate().next_sibling_id(id);
            if let Some(prev) = prev.as_ref() {
                let mut m = dom.mutate();
                if prev.text != node.text {
                    m.set_node_text(id, &node.text)
                }
                for k in prev.attrs.keys().filter(|k| !node.attrs.contains_key(*k)) {
                    m.clear_attribute(id, attr_name(k));
                }
                for (k, v) in &node.attrs {
                    if prev.attrs.get(k) != Some(v) {
                        m.set_attribute(id, attr_name(k), v)
                    }
                }
                for k in prev
                    .dynamic
                    .keys()
                    .filter(|k| !node.dynamic.contains_key(*k))
                {
                    m.remove_style_property(id, k)
                }
            }
            let declarations = match &node.inline {
                Some(InlineStyle::Static(n)) => Some(
                    book.inline
                        .get(*n)
                        .ok_or("Inline style index out of range")?,
                ),
                Some(InlineStyle::Typed(values)) => Some(values.as_ref()),
                None => None,
            };
            let changed = node.inline.as_ref() != prev.as_ref().and_then(|x| x.inline.as_ref())
                || (self.inline_scale != Some(dom.viewport().scale())
                    && declarations.is_some_and(styles::has_image_set));
            if changed {
                styles::inline(dom, id, declarations.unwrap_or(&vec![]))?;
            }
            for (k, v) in &node.dynamic {
                if prev.as_ref().and_then(|p| p.dynamic.get(k)) != Some(v) || changed {
                    dom.mutate().set_style_property(id, k, v)
                }
            }
            if let Some(size) = node.intrinsic {
                self.image_sizes.insert(id, size);
            } else {
                self.image_sizes.remove(&id);
            }
            if node.handlers.is_empty() {
                self.listeners.remove(&id);
            } else {
                self.listeners
                    .insert(id, std::mem::take(&mut node.handlers));
            }
            if node.reference != prev.as_ref().map(|x| x.reference).unwrap_or_default() {
                if let Some((_, r)) = self.refs.remove(&id) {
                    cx.call(r, V::Undefined, &[])?;
                }
                if !node.reference.nullish() {
                    self.attach.push((id, node.reference));
                }
            }
            let child_nodes = std::mem::take(&mut node.children);
            let children = if child_nodes.is_empty() && children.is_empty() {
                Vec::new()
            } else {
                self.reconcile(cx, dom, id, children, child_nodes, book)?
            };
            next.push(Mounted { id, node, children });
        }
        for obsolete in remaining.into_values() {
            self.release(cx, &obsolete)?;
            dom.mutate().remove_and_drop_node(obsolete.id);
        }
        Ok(next)
    }
}
impl Cx {
    pub(crate) fn attach_ref(&self, reference: V, value: V) -> Result<V> {
        if reference.nullish() {
            return Ok(V::Undefined);
        }
        if self.is_function(reference) {
            let cleanup = self.call(reference, V::Undefined, &[value])?;
            if self.is_function(cleanup) {
                return Ok(cleanup);
            }
        } else {
            self.set(reference, "current", value)?;
        }
        Ok(self.function(
            "detachRef",
            |cx, env, _, _| {
                if cx.is_function(env[0]) {
                    cx.call(env[0], V::Undefined, &[V::Null])?;
                } else {
                    cx.set(env[0], "current", V::Null)?;
                }
                Ok(V::Undefined)
            },
            &[reference],
        ))
    }
}
