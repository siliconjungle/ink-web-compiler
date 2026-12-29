//! Keyed collections used by compiled applications. Each entry keeps an
//! increasing position so active iterators observe insertions and deletions
//! without holding a Rust borrow across a call to a user handler.
use crate::{Cx, Result, V, arg, value::Data};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    rc::Rc,
};

#[derive(Hash, Eq, PartialEq)]
enum Key {
    Undefined,
    Null,
    Boolean(bool),
    Number(u64),
    Text(String),
    Identity(usize),
}

fn key(cx: &Cx, value: V) -> Key {
    match value {
        V::Undefined => Key::Undefined,
        V::Null => Key::Null,
        V::Bool(b) => Key::Boolean(b),
        V::Num(n) if n.is_nan() => Key::Number(f64::NAN.to_bits()),
        V::Num(n) => Key::Number(if n == 0. { 0 } else { n.to_bits() }),
        V::Id(i) if !cx.is_string(value) => Key::Identity(i),
        _ => Key::Text(cx.text(value)),
    }
}

#[derive(Default)]
pub(crate) struct Collection {
    pub(crate) map: bool,
    names: HashMap<Key, usize>,
    entries: BTreeMap<usize, (V, V)>,
    next: usize,
}
impl Collection {
    pub(crate) fn roots(&self, roots: &mut Vec<V>) {
        for &(k, v) in self.entries.values() {
            roots.extend([k, v]);
        }
    }
    pub(crate) fn size(&self) -> V {
        V::Num(self.entries.len() as f64)
    }
    fn insert(&mut self, cx: &Cx, k: V, v: V) {
        let id = key(cx, k);
        let k = if k == V::Num(0.) { V::Num(0.) } else { k };
        let index = *self.names.entry(id).or_insert_with(|| {
            self.next += 1;
            self.next - 1
        });
        self.entries
            .insert(index, (k, if self.map { v } else { k }));
    }
    fn lookup(&self, cx: &Cx, k: V) -> Option<V> {
        self.names.get(&key(cx, k)).map(|i| self.entries[i].1)
    }
    fn delete(&mut self, cx: &Cx, k: V) -> bool {
        self.names
            .remove(&key(cx, k))
            .and_then(|i| self.entries.remove(&i))
            .is_some()
    }
}

pub(crate) struct Cursor {
    pub(crate) source: V,
    kind: &'static str,
    position: usize,
}
impl Cursor {
    fn advance(&mut self, cx: &Cx) -> Option<V> {
        let (k, v) = if let Some(value) = cx.array_item(self.source, self.position) {
            let i = self.position;
            self.position += 1;
            (V::Num(i as f64), value)
        } else {
            match cx.data(self.source) {
                Some(Data::Keyed(store)) => {
                    let records = store.borrow();
                    let Some((&i, &pair)) = records.entries.range(self.position..).next() else {
                        self.source = V::Undefined;
                        return None;
                    };
                    self.position = i + 1;
                    pair
                }
                _ => {
                    self.source = V::Undefined;
                    return None;
                }
            }
        };
        Some(match self.kind {
            "keys" => k,
            "entries" => cx.array(vec![k, v]),
            _ => v,
        })
    }
}

const SHARED: &[&str] = &[
    "delete", "clear", "forEach", "has", "keys", "entries", "values",
];
const MAP: &[&str] = &["get", "set", "getOrInsert", "getOrInsertComputed"];
const SET: &[&str] = &[
    "add",
    "union",
    "intersection",
    "difference",
    "symmetricDifference",
    "isSubsetOf",
    "isSupersetOf",
    "isDisjointFrom",
];

impl Cx {
    fn empty_collection(&self, map: bool) -> V {
        self.alloc(Data::Keyed(Rc::new(RefCell::new(Collection {
            map,
            ..Default::default()
        }))))
    }
    pub fn new_collection(&self, name: &'static str, args: &[V]) -> Result<V> {
        let map = name == "Map";
        let result = self.empty_collection(map);
        let Some(Data::Keyed(store)) = self.data(result) else {
            unreachable!()
        };
        let source = arg(args, 0);
        if !source.nullish() {
            for item in self.iter(source)? {
                let (k, v) = if map {
                    if !matches!(self.ty(item), "object" | "function") || item.nullish() {
                        return Err("Expected an entry object in Map constructor".into());
                    }
                    (self.get(item, "0")?, self.get(item, "1")?)
                } else {
                    (item, item)
                };
                store.borrow_mut().insert(self, k, v);
            }
        }
        Ok(result)
    }

    pub fn iter(&self, v: V) -> Result<Box<dyn Iterator<Item = V> + '_>> {
        let cursor = match self.data(v) {
            Some(Data::Cursor(c)) => c,
            Some(Data::Keyed(store)) => {
                let kind = if store.borrow().map {
                    "entries"
                } else {
                    "values"
                };
                Rc::new(RefCell::new(Cursor {
                    source: v,
                    kind,
                    position: 0,
                }))
            }
            Some(Data::Array(_)) => {
                let mut i = 0;
                return Ok(Box::new(std::iter::from_fn(move || {
                    let value = self.array_item(v, i)?;
                    i += 1;
                    Some(value)
                })));
            }
            _ if self.is_string(v) => return Ok(Box::new(self.values(v)?.into_iter())),
            _ => return Err(format!("{} is not iterable", self.text(v)).into()),
        };
        Ok(Box::new(std::iter::from_fn(move || {
            cursor.borrow_mut().advance(self)
        })))
    }

    pub(crate) fn cursor(&self, source: V, kind: &str) -> Result<V> {
        let kind = match kind {
            "keys" => "keys",
            "entries" => "entries",
            "values" => "values",
            _ => return Err("Invalid iterator".into()),
        };
        Ok(self.alloc(Data::Cursor(Rc::new(RefCell::new(Cursor {
            source,
            kind,
            position: 0,
        })))))
    }

    pub(crate) fn collection_get(&self, receiver: V, name: &str) -> V {
        let method = match self.data(receiver) {
            Some(Data::Keyed(store)) => {
                if name == "size" {
                    return store.borrow().size();
                }
                let names = if store.borrow().map { MAP } else { SET };
                SHARED.iter().chain(names).find(|s| **s == name).copied()
            }
            Some(Data::Cursor(_)) if name == "next" => Some("next"),
            _ => None,
        };
        let Some(name) = method else {
            return V::Undefined;
        };
        self.function(
            name,
            |cx, env, this, args| {
                let V::Lit(name) = env[0] else { unreachable!() };
                cx.collection_method(this, name, args)
            },
            &[V::Lit(name)],
        )
    }
    fn collection_method(&self, receiver: V, name: &str, args: &[V]) -> Result<V> {
        let store = match self.data(receiver) {
            Some(Data::Keyed(store)) => store,
            Some(Data::Cursor(c)) if name == "next" => {
                let value = c.borrow_mut().advance(self);
                return Ok(self.object(&[
                    ("done", V::Bool(value.is_none())),
                    ("value", value.unwrap_or_default()),
                ]));
            }
            _ => return Err(format!("Invalid receiver for {name}").into()),
        };
        let a = arg(args, 0);
        let b = arg(args, 1);
        let map = store.borrow().map;
        match name {
            "get" if map => Ok(store.borrow().lookup(self, a).unwrap_or_default()),
            "getOrInsert" | "getOrInsertComputed" if map => {
                if name == "getOrInsertComputed" && !self.is_function(b) {
                    return Err("Missing factory".into());
                }
                if let Some(value) = store.borrow().lookup(self, a) {
                    return Ok(value);
                }
                let k = if a == V::Num(0.) { V::Num(0.) } else { a };
                let value = if name == "getOrInsertComputed" {
                    self.call(b, V::Undefined, &[k])?
                } else {
                    b
                };
                store.borrow_mut().insert(self, k, value);
                Ok(value)
            }
            "has" => Ok(V::Bool(store.borrow().lookup(self, a).is_some())),
            "add" | "set" if map == (name == "set") => {
                store.borrow_mut().insert(self, a, b);
                Ok(receiver)
            }
            "delete" => Ok(V::Bool(store.borrow_mut().delete(self, a))),
            "clear" => {
                let mut store = store.borrow_mut();
                store.names.clear();
                store.entries.clear();
                Ok(V::Undefined)
            }
            "keys" | "values" | "entries" => self.cursor(receiver, name),
            "forEach" => {
                if !self.is_function(a) {
                    return Err("Missing forEach callback".into());
                }
                let mut position = 0;
                loop {
                    let Some((&i, &(k, v))) = store.borrow().entries.range(position..).next()
                    else {
                        break;
                    };
                    position = i + 1;
                    self.call(a, b, &[v, k, receiver])?;
                }
                Ok(V::Undefined)
            }
            _ if !map && SET.contains(&name) => self.set_operation(name, &store.borrow(), a),
            _ => Err(format!("Invalid receiver for {name}").into()),
        }
    }
    fn set_operation(&self, name: &str, left: &Collection, other: V) -> Result<V> {
        let Some(Data::Keyed(rhs)) = self.data(other) else {
            return Err("Expected a Set or Map".into());
        };
        let right = rhs.borrow();
        let left_in_right = || left.names.keys().all(|k| right.names.contains_key(k));
        let right_in_left = || right.names.keys().all(|k| left.names.contains_key(k));
        match name {
            "isSubsetOf" => return Ok(V::Bool(left_in_right())),
            "isSupersetOf" => return Ok(V::Bool(right_in_left())),
            "isDisjointFrom" => {
                return Ok(V::Bool(
                    !left.names.keys().any(|k| right.names.contains_key(k)),
                ));
            }
            _ => (),
        }
        let mut result = Collection::default();
        let small = left.entries.len() <= right.entries.len();
        let (first, second) = if name == "intersection" && !small {
            (&*right, left)
        } else {
            (left, &*right)
        };
        for &(k, _) in first.entries.values() {
            let common = second.lookup(self, k).is_some();
            if name == "union" || (name == "intersection") == common {
                result.insert(self, k, k)
            }
        }
        if matches!(name, "union" | "symmetricDifference") {
            for &(k, _) in second.entries.values() {
                if first.lookup(self, k).is_none() {
                    result.insert(self, k, k)
                }
            }
        }
        Ok(self.alloc(Data::Keyed(Rc::new(RefCell::new(result)))))
    }
    pub(crate) fn group_by(&self, map: bool, source: V, callback: V) -> Result<V> {
        if !self.is_function(callback) {
            return Err("Missing groupBy callback".into());
        }
        let result = if map {
            self.empty_collection(true)
        } else {
            self.object(&[])
        };
        let store = match self.data(result) {
            Some(Data::Keyed(store)) => Some(store),
            _ => None,
        };
        for (i, item) in self.iter(source)?.enumerate() {
            let k = self.call(callback, V::Undefined, &[item, V::Num(i as f64)])?;
            let bucket = if let Some(store) = &store {
                let current = store.borrow().lookup(self, k);
                current.unwrap_or_else(|| {
                    let group = self.array(vec![]);
                    store.borrow_mut().insert(self, k, group);
                    group
                })
            } else {
                let name = self.text(k);
                let group = self.get(result, &name)?;
                if group.missing() {
                    self.set(result, &name, self.array(vec![]))?
                } else {
                    group
                }
            };
            self.push_item(bucket, item);
        }
        Ok(result)
    }
}
