//! Data shared by statically compiled Rust functions. Closures store a Rust
//! function pointer and references to the lexical bindings they capture.
//! The heap is traced between updates, never while Rust locals are live.

use crate::{Result, hooks::Hooks};
use indexmap::IndexMap;
use std::cell::{Cell, RefCell};

pub type Code = fn(&Cx, &[V], V, &[V]) -> Result<V>;

#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub enum V {
    #[default]
    Undefined,
    Null,
    Bool(bool),
    Num(f64),
    Lit(&'static str),
    Id(usize),
}

impl V {
    pub fn nullish(self) -> bool {
        matches!(self, Self::Null | Self::Undefined)
    }
    pub fn missing(self) -> bool {
        matches!(self, Self::Undefined)
    }
}

pub fn arg(args: &[V], index: usize) -> V {
    args.get(index).copied().unwrap_or_default()
}

#[derive(Clone, PartialEq)]
pub(crate) enum InlineStyle {
    Static(usize),
    Typed(std::rc::Rc<crate::styles::Declarations>),
}

#[derive(Clone)]
pub(crate) enum Data {
    Style(InlineStyle),
    MixedStyle(
        std::rc::Rc<crate::styles::Declarations>,
        Vec<(String, String)>,
    ),
    Text(String),
    ImageHint(&'static str, crate::images::Hint),
    Error {
        name: &'static str,
        message: V,
        errors: V,
    },
    Promise(std::rc::Rc<RefCell<crate::promises::State>>),
    Frame(std::rc::Rc<crate::futures::Frame>),
    Object(IndexMap<String, V>),
    Namespace(IndexMap<String, V>),
    Array(Vec<V>),
    Keyed(std::rc::Rc<RefCell<crate::collections::Collection>>),
    Cursor(std::rc::Rc<RefCell<crate::collections::Cursor>>),
    Function {
        name: &'static str,
        code: Code,
        env: Vec<V>,
        fields: IndexMap<String, V>,
    },
    Element {
        tag: V,
        key: V,
        props: V,
    },
    Binding(V),
}

#[derive(Default)]
struct Heap {
    items: Vec<Option<Data>>,
    free: Vec<usize>,
}

#[derive(Default)]
pub struct Cx {
    heap: RefCell<Heap>,
    pub(crate) jobs: crate::promises::Jobs,
    pub(crate) running: crate::futures::Running,
    pub(crate) owner: std::rc::Weak<Cx>,
    pub(crate) hooks: RefCell<Hooks>,
    pub(crate) changed: Cell<bool>,
    pub(crate) now: Cell<u64>,
    pub(crate) focus_request: Cell<Option<(V, bool)>>,
    pub(crate) mounted: Cell<Option<V>>,
    pub(crate) mount_id: Cell<Option<&'static str>>,
    pub(crate) allocated: Cell<bool>,
    pub(crate) width: Cell<u32>,
    pub(crate) height: Cell<u32>,
    pub(crate) depth: Cell<usize>,
    pub(crate) steps: Cell<usize>,
}

// A suspended future owns a reference to its context. Clear outstanding
// heap frames at teardown, even if setup failed before the first paint.
pub(crate) struct Session(std::rc::Rc<Cx>);
impl Default for Session {
    fn default() -> Self {
        Self(std::rc::Rc::new_cyclic(|owner| Cx {
            owner: owner.clone(),
            ..Cx::default()
        }))
    }
}
impl std::ops::Deref for Session {
    type Target = Cx;
    fn deref(&self) -> &Cx {
        &self.0
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.0.heap.borrow_mut().items.clear();
    }
}

impl Cx {
    pub(crate) fn retain_raised(&self, error: &(dyn std::error::Error + 'static)) {
        if let Some(e) = error.downcast_ref::<Raised>() {
            self.retain_local(e.value);
        }
    }
    pub(crate) fn alloc(&self, data: Data) -> V {
        self.allocated.set(true);
        let mut heap = self.heap.borrow_mut();
        if let Some(i) = heap.free.pop() {
            heap.items[i] = Some(data);
            self.retain_local(V::Id(i))
        } else {
            let i = heap.items.len();
            heap.items.push(Some(data));
            self.retain_local(V::Id(i))
        }
    }
    pub(crate) fn collect(&self, mut roots: Vec<V>) {
        self.hooks.borrow().roots(&mut roots);
        self.jobs.roots(&mut roots);
        roots.extend(self.mounted.get());
        if let Some((value, _)) = self.focus_request.get() {
            roots.push(value)
        }
        self.allocated.set(false);
        let mut heap = self.heap.borrow_mut();
        let mut seen = vec![false; heap.items.len()];
        while let Some(v) = roots.pop() {
            let V::Id(i) = v else { continue };
            if std::mem::replace(&mut seen[i], true) {
                continue;
            }
            match heap.items[i].as_ref().expect("dangling view value") {
                Data::Text(_) | Data::ImageHint(..) | Data::Style(_) | Data::MixedStyle(..) => (),
                Data::Object(o) | Data::Namespace(o) => roots.extend(o.values().copied()),
                Data::Array(a) => roots.extend_from_slice(a),
                Data::Keyed(records) => records.borrow().roots(&mut roots),
                Data::Cursor(cursor) => roots.push(cursor.borrow().source),
                Data::Function { env, fields, .. } => {
                    roots.extend_from_slice(env);
                    roots.extend(fields.values().copied());
                }
                Data::Element { tag, props, key } => roots.extend([*tag, *props, *key]),
                Data::Binding(v) => roots.push(*v),
                Data::Error {
                    message, errors, ..
                } => roots.extend([*message, *errors]),
                Data::Promise(state) => state.borrow().roots(&mut roots),
                Data::Frame(frame) => frame.roots(&mut roots),
            }
        }
        for (i, keep) in seen.iter().enumerate() {
            if !keep && heap.items[i].take().is_some() {
                heap.free.push(i)
            }
        }
    }
    pub(crate) fn data(&self, v: V) -> Option<Data> {
        let V::Id(i) = v else { return None };
        self.heap.borrow().items[i].clone()
    }
    pub fn mixed_style(
        &self,
        (declarations, pairs): (crate::styles::Declarations, Vec<(String, String)>),
    ) -> V {
        self.alloc(Data::MixedStyle(std::rc::Rc::new(declarations), pairs))
    }
    pub fn inline_style(&self, index: usize) -> V {
        self.alloc(Data::Style(InlineStyle::Static(index)))
    }
    pub fn typed_style(&self, declarations: crate::styles::Declarations) -> V {
        self.alloc(Data::Style(InlineStyle::Typed(std::rc::Rc::new(
            declarations,
        ))))
    }
    pub fn string(&self, value: impl Into<String>) -> V {
        self.alloc(Data::Text(value.into()))
    }
    pub fn array(&self, values: Vec<V>) -> V {
        self.alloc(Data::Array(values))
    }
    pub fn object(&self, entries: &[(&str, V)]) -> V {
        self.alloc(Data::Object(
            entries.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
        ))
    }
    pub fn namespace(&self, bindings: &[(&str, V)]) -> V {
        self.alloc(Data::Namespace(
            bindings.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
        ))
    }
    pub fn exported(&self, value: V) -> V {
        self.alloc(Data::Binding(value))
    }
    pub fn component(&self, tag: V, props: V) -> V {
        // Keep identity separate from user-visible props, including for spreads.
        // Copy only when a caller actually provided a key.
        let keyed = if let V::Id(i) = props
            && let Some(Data::Object(fields)) = &self.heap.borrow().items[i]
            && fields.contains_key("key")
        {
            let mut fields = fields.clone();
            let key = fields.shift_remove("key").unwrap_or_default();
            Some((key, fields))
        } else {
            None
        };
        let (key, props) = match keyed {
            Some((raw, fields)) => {
                let key = if raw.missing() {
                    V::Null
                } else {
                    self.string(self.text(raw))
                };
                (key, self.alloc(Data::Object(fields)))
            }
            None => (V::Null, props),
        };
        self.alloc(Data::Element { tag, props, key })
    }
    pub fn function(&self, name: &'static str, code: Code, env: &[V]) -> V {
        self.alloc(Data::Function {
            name,
            code,
            env: env.to_vec(),
            fields: IndexMap::new(),
        })
    }
    pub fn binding(&self) -> V {
        self.alloc(Data::Binding(V::Undefined))
    }
    pub fn read(&self, id: V) -> V {
        let Some(Data::Binding(value)) = self.data(id) else {
            unreachable!("expected a lexical binding")
        };
        self.retain_local(value)
    }
    pub fn write(&self, id: V, value: V) -> V {
        let V::Id(i) = id else {
            unreachable!("expected a lexical binding")
        };
        let mut heap = self.heap.borrow_mut();
        let Some(Data::Binding(slot)) = heap.items[i].as_mut() else {
            unreachable!("expected a lexical binding")
        };
        *slot = value;
        value
    }
    pub fn is_function(&self, value: V) -> bool {
        matches!(self.data(value), Some(Data::Function { .. }))
    }
    pub fn is_string(&self, value: V) -> bool {
        matches!(value, V::Lit(_))
            || matches!(self.data(value), Some(Data::Text(_) | Data::ImageHint(..)))
    }
    pub fn ty(&self, v: V) -> &'static str {
        match v {
            V::Bool(_) => "boolean",
            V::Num(_) => "number",
            V::Undefined => "undefined",
            V::Null => "object",
            V::Lit(_) => "string",
            V::Id(_) => match self.data(v) {
                Some(Data::Text(_) | Data::ImageHint(..)) => "string",
                Some(Data::Function { .. }) => "function",
                _ => "object",
            },
        }
    }
    pub fn truth(&self, v: V) -> bool {
        match v {
            V::Null | V::Undefined => false,
            V::Bool(b) => b,
            V::Num(x) => x != 0. && !x.is_nan(),
            V::Lit(s) => !s.is_empty(),
            V::Id(i) => match &self.heap.borrow().items[i] {
                Some(Data::Text(s)) => !s.is_empty(),
                Some(Data::ImageHint(s, _)) => !s.is_empty(),
                _ => true,
            },
        }
    }
    pub fn text(&self, v: V) -> String {
        self.to_text(v, &mut Vec::new())
    }
    fn to_text(&self, v: V, stack: &mut Vec<V>) -> String {
        match v {
            V::Undefined => "undefined".into(),
            V::Null => "null".into(),
            V::Num(n) => ryu_js::Buffer::new().format(n).to_owned(),
            V::Bool(b) => b.to_string(),
            V::Lit(l) => l.to_owned(),
            V::Id(_) => match self.data(v) {
                Some(Data::Text(s)) => s,
                Some(Data::ImageHint(s, _)) => s.to_string(),
                Some(Data::Promise(_)) => "[object Promise]".to_owned(),
                Some(Data::Error { name, message, .. }) => {
                    let details = self.text(message);
                    if details.is_empty() {
                        name.to_owned()
                    } else {
                        format!("{name}: {details}")
                    }
                }
                Some(Data::Array(a)) => {
                    if stack.contains(&v) || stack.len() > 128 {
                        return String::new();
                    }
                    stack.push(v);
                    let t = a
                        .into_iter()
                        .map(|x| {
                            if x.nullish() {
                                String::new()
                            } else {
                                self.to_text(x, stack)
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(",");
                    stack.pop();
                    t
                }
                Some(Data::Function { name, .. }) => format!("[function {name}]"),
                Some(Data::Keyed(set)) => if set.borrow().map {
                    "[object Map]"
                } else {
                    "[object Set]"
                }
                .to_owned(),
                _ => "[object Object]".into(),
            },
        }
    }
    pub fn number(&self, v: V) -> f64 {
        match v {
            V::Num(n) => n,
            V::Bool(b) => f64::from(u8::from(b)),
            V::Null => 0.,
            V::Undefined => f64::NAN,
            _ => {
                let raw = self.text(v);
                let s = raw.trim();
                if s.is_empty() {
                    0.
                } else if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                    u64::from_str_radix(hex, 16)
                        .map(|n| n as f64)
                        .unwrap_or(f64::NAN)
                } else {
                    s.parse().unwrap_or(f64::NAN)
                }
            }
        }
    }
    pub fn i32(&self, v: V) -> i32 {
        (self.number(v).trunc().rem_euclid(4_294_967_296.) as u32) as i32
    }
    pub fn add(&self, a: V, b: V) -> V {
        let numeric = |v| matches!(self.ty(v), "number" | "boolean" | "undefined") || v == V::Null;
        if numeric(a) && numeric(b) {
            return V::Num(self.number(a) + self.number(b));
        }
        self.string(self.text(a) + &self.text(b))
    }
    pub fn equal(&self, a: V, b: V) -> bool {
        a == b || self.is_string(a) && self.is_string(b) && self.text(a) == self.text(b)
    }
    pub fn loose_equal(&self, a: V, b: V) -> bool {
        if a.nullish() || b.nullish() {
            return a.nullish() && b.nullish();
        }
        if self.ty(a) == self.ty(b) {
            return self.equal(a, b);
        }
        self.number(a) == self.number(b)
    }
    pub fn compare(&self, a: V, b: V, inclusive: bool) -> bool {
        if self.is_string(a) && self.is_string(b) {
            let cmp = self.text(a).encode_utf16().cmp(self.text(b).encode_utf16());
            if inclusive { cmp.is_le() } else { cmp.is_lt() }
        } else if inclusive {
            self.number(a) <= self.number(b)
        } else {
            self.number(a) < self.number(b)
        }
    }
    pub fn entries(&self, v: V) -> Vec<(String, V)> {
        match self.data(v) {
            Some(Data::Object(o)) => o.into_iter().collect(),
            Some(Data::Namespace(o)) => o.into_iter().map(|(k, id)| (k, self.read(id))).collect(),
            Some(Data::Function { fields, .. }) => fields.into_iter().collect(),
            Some(Data::Element {
                tag,
                props,
                key: identity,
            }) => {
                vec![
                    ("type".to_string(), tag),
                    ("key".to_string(), identity),
                    ("props".to_string(), props),
                ]
            }
            Some(Data::Array(a)) => a
                .into_iter()
                .enumerate()
                .map(|(k, v)| (k.to_string(), v))
                .collect(),
            _ if self.is_string(v) => self
                .text(v)
                .chars()
                .enumerate()
                .map(|(k, c)| (k.to_string(), self.string(c.to_string())))
                .collect(),
            _ => Vec::new(),
        }
    }
    pub(crate) fn array_item(&self, v: V, i: usize) -> Option<V> {
        let V::Id(id) = v else { return None };
        let heap = self.heap.borrow();
        let Some(Data::Array(a)) = &heap.items[id] else {
            return None;
        };
        a.get(i).copied()
    }
    pub(crate) fn push_item(&self, v: V, value: V) {
        let V::Id(id) = v else { unreachable!() };
        let mut heap = self.heap.borrow_mut();
        let Some(Data::Array(a)) = &mut heap.items[id] else {
            unreachable!()
        };
        a.push(value);
    }
    pub fn values(&self, v: V) -> Result<Vec<V>> {
        let values = self.values_inner(v)?;
        if self.running.is_active() {
            for v in &values {
                self.retain_local(*v);
            }
        }
        Ok(values)
    }
    fn values_inner(&self, v: V) -> Result<Vec<V>> {
        match self.data(v) {
            Some(Data::Array(a)) => Ok(a),
            Some(Data::Keyed(_) | Data::Cursor(_)) => Ok(self.iter(v)?.collect()),
            _ if self.is_string(v) => Ok(self
                .text(v)
                .chars()
                .map(|c| self.string(c.to_string()))
                .collect()),
            _ => Err(format!("{} is not iterable", self.text(v)).into()),
        }
    }
    pub fn length(&self, v: V) -> usize {
        if let V::Id(id) = v
            && let Some(Data::Array(a)) = &self.heap.borrow().items[id]
        {
            return a.len();
        }
        self.text(v).encode_utf16().count()
    }
    pub fn get(&self, receiver: V, key: &str) -> Result<V> {
        self.get_inner(receiver, key).map(|v| self.retain_local(v))
    }
    fn get_inner(&self, receiver: V, key: &str) -> Result<V> {
        if receiver.nullish() {
            return Err(format!("Cannot read '{key}' on {}", self.text(receiver)).into());
        }
        if let V::Id(id) = receiver {
            if matches!(
                &self.heap.borrow().items[id],
                Some(Data::Keyed(_) | Data::Cursor(_))
            ) {
                return Ok(self.collection_get(receiver, key));
            }
            if matches!(&self.heap.borrow().items[id], Some(Data::Promise(_))) {
                return self.promise_field(key);
            }
            match &self.heap.borrow().items[id] {
                Some(Data::Error {
                    name,
                    message,
                    errors,
                }) => {
                    return Ok(match key {
                        "name" => V::Lit(name),
                        "message" => *message,
                        "errors" => *errors,
                        _ => V::Undefined,
                    });
                }
                Some(Data::Object(o)) => return Ok(o.get(key).copied().unwrap_or_default()),
                Some(Data::Namespace(o)) => {
                    return Ok(o.get(key).map(|id| self.read(*id)).unwrap_or_default());
                }
                Some(Data::Element {
                    tag,
                    props,
                    key: identity,
                }) => {
                    return Ok(match key {
                        "type" => *tag,
                        "key" => *identity,
                        "ref" => {
                            let r = self.get(*props, "ref")?;
                            if r.missing() { V::Null } else { r }
                        }
                        "props" => *props,
                        _ => V::Undefined,
                    });
                }
                Some(Data::Function { name, .. }) if key == "name" => return Ok(V::Lit(name)),
                Some(Data::Function { fields, .. }) => {
                    return Ok(fields.get(key).copied().unwrap_or_default());
                }
                Some(Data::Array(a)) => {
                    return Ok(if key == "length" {
                        V::Num(a.len() as f64)
                    } else {
                        index(key)
                            .and_then(|i| a.get(i))
                            .copied()
                            .unwrap_or_default()
                    });
                }
                _ => (),
            }
        }
        if self.is_string(receiver) {
            if key == "length" {
                return Ok(V::Num(self.length(receiver) as f64));
            }
            if let Some(n) = index(key) {
                return Ok(self
                    .text(receiver)
                    .encode_utf16()
                    .nth(n)
                    .map(|c| self.string(String::from_utf16_lossy(&[c])))
                    .unwrap_or_default());
            }
        }
        Ok(V::Undefined)
    }
    pub fn has(&self, v: V, key: &str) -> bool {
        if let Some(Data::Object(o) | Data::Namespace(o)) = self.data(v) {
            return o.contains_key(key);
        }
        self.get(v, key).is_ok_and(|x| !x.missing())
    }
    pub fn set(&self, object: V, key: &str, value: V) -> Result<V> {
        let V::Id(id) = object else {
            return Err(format!("Cannot set '{key}' on {}", self.text(object)).into());
        };
        let len = if key == "length" {
            self.number(value)
        } else {
            0.
        };
        let mut heap = self.heap.borrow_mut();
        match &mut heap.items[id] {
            Some(Data::Object(o)) | Some(Data::Function { fields: o, .. }) => {
                o.insert(key.to_string(), value);
            }
            Some(Data::Array(a))
                if key == "length" && (0.0..=16_000_000.0).contains(&len) && len.fract() == 0. =>
            {
                a.resize(len as usize, V::Undefined)
            }
            Some(Data::Array(a)) => {
                let i = index(key)
                    .filter(|&n| n < 16_000_000)
                    .ok_or("Invalid list index")?;
                if i >= a.len() {
                    a.resize(i + 1, V::Undefined)
                }
                a[i] = value;
            }
            _ => return Err(format!("Cannot set '{key}' on this value").into()),
        }
        Ok(value)
    }
    pub fn delete(&self, object: V, key: &str) -> Result<V> {
        if object.nullish() {
            return Err("Cannot delete from a null value".into());
        }
        if let V::Id(id) = object {
            match &mut self.heap.borrow_mut().items[id] {
                Some(Data::Object(o)) | Some(Data::Function { fields: o, .. }) => {
                    o.shift_remove(key);
                }
                Some(Data::Array(a)) => {
                    if let Some(v) = index(key).and_then(|i| a.get_mut(i)) {
                        *v = V::Undefined
                    }
                }
                _ => (),
            }
        }
        Ok(V::Bool(true))
    }
    pub fn spread(&self, dest: V, source: V, skip: &[&str]) -> Result<V> {
        for (k, v) in self.entries(source) {
            if !skip.contains(&k.as_str()) {
                self.set(dest, &k, v)?;
            }
        }
        Ok(dest)
    }
    pub(crate) fn replace_list(&self, id: V, a: Vec<V>) {
        if let V::Id(i) = id {
            self.heap.borrow_mut().items[i] = Some(Data::Array(a))
        }
    }
    pub fn error(&self, name: &'static str, details: V) -> V {
        let message = if details.missing() {
            V::Lit("")
        } else {
            self.string(self.text(details))
        };
        self.alloc(Data::Error {
            name,
            message,
            errors: V::Undefined,
        })
    }
    pub fn raise(&self, value: V) -> Box<dyn std::error::Error> {
        Box::new(Raised {
            value,
            message: self.text(value),
        })
    }
    pub fn catch(&self, err: Box<dyn std::error::Error>) -> Result<V> {
        if self.steps.get() > 5_000_000 {
            return Err(err);
        }
        if let Some(raised) = err.downcast_ref::<Raised>() {
            return Ok(raised.value);
        }
        Ok(self.error("TypeError", self.string(err.to_string())))
    }
    pub fn instance_of(&self, v: V, ctor: V) -> Result<V> {
        if !self.is_function(ctor) {
            return Err("Expected a constructor on the right of instanceof".into());
        }
        let name = self.text(self.get(ctor, "name")?);
        let yes = match self.data(v) {
            None | Some(Data::Text(_) | Data::ImageHint(..)) => false,
            _ if name == "Object" => true,
            Some(Data::Error { name: kind, .. }) => name == "Error" || name == kind,
            Some(Data::Array(_)) => name == "Array",
            Some(Data::Promise(_)) => name == "Promise",
            Some(Data::Keyed(set)) => name == if set.borrow().map { "Map" } else { "Set" },
            _ => self.get(v, "constructor")? == ctor,
        };
        Ok(V::Bool(yes))
    }
    pub fn tick(&self) -> Result<()> {
        let steps = self.steps.get() + 1;
        if steps > 5_000_000 {
            return Err("View exceeded the per-update loop budget".into());
        }
        self.steps.set(steps);
        Ok(())
    }
    pub fn call(&self, callee: V, this: V, args: &[V]) -> Result<V> {
        self.tick()?;
        let Some(Data::Function {
            code, env, name, ..
        }) = self.data(callee)
        else {
            return Err(format!("{} is not callable", self.text(callee)).into());
        };
        let depth = self.depth.get();
        if depth >= 128 {
            return Err("View exceeded the call depth limit".into());
        }
        self.depth.set(depth + 1);
        let result = code(self, &env, this, args);
        self.depth.set(depth);
        result.map_err(|mut err| {
            if let Some(raised) = err.downcast_mut::<Raised>() {
                raised.message.push_str(&format!("\n  in {name}"));
                err
            } else {
                format!("{err}\n  in {name}").into()
            }
        })
    }
}
#[derive(Debug)]
struct Raised {
    value: V,
    message: String,
}
impl std::fmt::Display for Raised {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for Raised {}

fn index(key: &str) -> Option<usize> {
    if key.starts_with('+') || key.len() > 1 && key.starts_with('0') {
        None
    } else {
        key.parse().ok()
    }
}
