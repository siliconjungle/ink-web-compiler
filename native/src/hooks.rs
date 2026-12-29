//! State belongs to a mounted component and hook position. An explicit JSX
//! key is part of the position, so keyed children keep state across moves.

use crate::{Cx, Result, V, arg, value::Data};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(crate) struct Hooks {
    path: String,
    index: usize,
    live: HashSet<String>,
    slots: IndexMap<(String, usize), Slot>,
    effects: Vec<(String, usize)>,
    finished: HashMap<String, usize>,
    context: Vec<(V, V)>,
    pub(crate) timers: Vec<Timer>,
    next_timer: u64,
}

struct Slot {
    kind: &'static str,
    value: V,
    deps: Option<Vec<V>>,
    cleanup: V,
}

#[derive(Clone)]
pub(crate) struct Timer {
    id: u64,
    when: u64,
    interval: Option<u64>,
    callback: V,
    args: Vec<V>,
}

impl Hooks {
    pub(crate) fn roots(&self, roots: &mut Vec<V>) {
        for slot in self.slots.values() {
            roots.extend([slot.value, slot.cleanup]);
            if let Some(deps) = &slot.deps {
                roots.extend(deps)
            }
        }
        for timer in &self.timers {
            roots.push(timer.callback);
            roots.extend(&timer.args);
        }
    }
    pub(crate) fn start(&mut self) {
        self.live.clear();
        self.finished.clear();
    }
    pub(crate) fn finish(&mut self, path: String) {
        self.finished.insert(path, self.finished.len());
    }
    pub(crate) fn enter(&mut self, path: &str) -> Result<()> {
        if !self.live.insert(path.to_string()) {
            return Err(format!("Duplicate component key at {path}").into());
        }
        self.index = 0;
        self.path = path.into();
        Ok(())
    }
    pub(crate) fn leave(&mut self) -> Result<()> {
        if self.slots.contains_key(&(self.path.clone(), self.index)) {
            return Err(format!("Fewer hooks rendered at {}", self.path).into());
        }
        self.path.clear();
        Ok(())
    }
    pub(crate) fn provide(&mut self, id: V, value: V) {
        self.context.push((id, value))
    }
    pub(crate) fn pop(&mut self) {
        self.context.pop();
    }
    fn position(&mut self, kind: &'static str) -> Result<(String, usize)> {
        if self.path.is_empty() {
            return Err(format!("{kind} must be called inside a component").into());
        }
        let pos = (self.path.clone(), self.index);
        self.index += 1;
        if let Some(slot) = self.slots.get(&pos)
            && slot.kind != kind
        {
            return Err(format!(
                "Hook order changed from {} to {kind} at {}",
                slot.kind, self.path
            )
            .into());
        }
        Ok(pos)
    }
}

impl Cx {
    pub(crate) fn once(&self, kind: &'static str, init: impl FnOnce() -> Result<V>) -> Result<V> {
        let pos = self.hooks.borrow_mut().position(kind)?;
        if let Some(slot) = self.hooks.borrow().slots.get(&pos) {
            return Ok(slot.value);
        }
        let value = init()?;
        self.hooks.borrow_mut().slots.insert(
            pos,
            Slot {
                kind,
                value,
                deps: None,
                cleanup: V::Undefined,
            },
        );
        Ok(value)
    }
    pub(crate) fn same(&self, a: V, b: V) -> bool {
        if let (V::Num(x), V::Num(y)) = (a, b) {
            return x.to_bits() == y.to_bits() || x.is_nan() && y.is_nan();
        }
        self.equal(a, b)
    }
    pub(crate) fn memo(&self, kind: &'static str, fun: V, dependencies: V) -> Result<V> {
        let pos = self.hooks.borrow_mut().position(kind)?;
        let deps = if dependencies.missing() {
            None
        } else {
            Some(self.values(dependencies)?)
        };
        let mut cleanup = V::Undefined;
        if let Some(slot) = self.hooks.borrow().slots.get(&pos) {
            if let (Some(old), Some(new)) = (&slot.deps, &deps)
                && old.len() == new.len()
                && old.iter().zip(new).all(|(a, b)| self.same(*a, *b))
            {
                return Ok(slot.value);
            }
            cleanup = slot.cleanup;
        }
        let value = if kind == "useMemo" {
            self.call(fun, V::Undefined, &[])?
        } else {
            fun
        };
        let mut hooks = self.hooks.borrow_mut();
        if matches!(
            kind,
            "useEffect" | "useLayoutEffect" | "useInsertionEffect" | "useImperativeHandle"
        ) {
            hooks.effects.push(pos.clone());
        }
        hooks.slots.insert(
            pos,
            Slot {
                kind,
                value,
                deps,
                cleanup,
            },
        );
        Ok(value)
    }
    /// A synchronous native commit still observes the order of the three
    /// effect phases. Finish children first and retain source order among
    /// hooks in one component. A ref is available to its parent's layout hook.
    pub(crate) fn commit(&self, attach: impl FnOnce() -> Result<()>) -> Result<()> {
        fn phase(kind: &str) -> usize {
            match kind {
                "useInsertionEffect" => 0,
                "useLayoutEffect" | "useImperativeHandle" => 1,
                _ => 2,
            }
        }
        let mut removed = [Vec::new(), Vec::new(), Vec::new()];
        let mut work = [Vec::new(), Vec::new(), Vec::new()];
        {
            let mut hooks = self.hooks.borrow_mut();
            let Hooks {
                live,
                slots,
                finished,
                effects,
                ..
            } = &mut *hooks;
            slots.retain(|(path, _), slot| {
                if live.contains(path) {
                    return true;
                }
                removed[phase(slot.kind)].push(slot.cleanup);
                false
            });
            effects.sort_by_key(|(path, _)| finished.get(path).copied());
            for pos in effects.drain(..) {
                if let Some(slot) = slots.get(&pos) {
                    work[phase(slot.kind)].push((pos, slot.cleanup, slot.value));
                }
            }
        }
        let mut attach = Some(attach);
        for (phase, (cleanups, effects)) in removed.into_iter().zip(work).enumerate() {
            for callback in cleanups.into_iter().chain(effects.iter().map(|x| x.1)) {
                if self.is_function(callback) {
                    self.call(callback, V::Undefined, &[])?;
                }
            }
            if phase == 1 {
                attach.take().unwrap()()?;
            }
            for (pos, _, effect) in effects {
                let cleanup = self.call(effect, V::Undefined, &[])?;
                if let Some(slot) = self.hooks.borrow_mut().slots.get_mut(&pos) {
                    slot.cleanup = cleanup;
                }
            }
        }
        Ok(())
    }
    fn state(&self, kind: &'static str, initial: V, reducer: V, init: V) -> Result<V> {
        let pair = self.once(kind, || {
            let cell = self.binding();
            let reduce = self.binding();
            let start = if self.is_function(init) {
                self.call(init, V::Undefined, &[initial])?
            } else if reducer.missing() && self.is_function(initial) {
                self.call(initial, V::Undefined, &[])?
            } else {
                initial
            };
            self.write(cell, start);
            let setter = self.function(
                "dispatch",
                |cx, env, _, args| {
                    let current = cx.read(env[0]);
                    let reducer = cx.read(env[1]);
                    let action = arg(args, 0);
                    let next = if !reducer.missing() {
                        cx.call(reducer, V::Undefined, &[current, action])?
                    } else if cx.is_function(action) {
                        cx.call(action, V::Undefined, &[current])?
                    } else {
                        action
                    };
                    if !cx.same(current, next) {
                        cx.write(env[0], next);
                        cx.changed.set(true)
                    }
                    Ok(V::Undefined)
                },
                &[cell, reduce],
            );
            Ok(self.array(vec![cell, reduce, setter]))
        })?;
        let p = self.values(pair)?;
        self.write(p[1], reducer);
        Ok(self.array(vec![self.read(p[0]), p[2]]))
    }
    pub(crate) fn next_deadline(&self) -> Option<u64> {
        self.hooks.borrow().timers.iter().map(|t| t.when).min()
    }
    pub(crate) fn run_timer(&self) -> Result<bool> {
        let event = {
            let mut hooks = self.hooks.borrow_mut();
            let Some((i, t)) = hooks
                .timers
                .iter()
                .enumerate()
                .min_by_key(|(_, t)| (t.when, t.id))
            else {
                return Ok(false);
            };
            if t.when > self.now.get() {
                return Ok(false);
            }
            let event = t.clone();
            if let Some(n) = event.interval {
                hooks.timers[i].when = self.now.get().saturating_add(n)
            } else {
                hooks.timers.remove(i);
            }
            event
        };
        self.call(event.callback, V::Undefined, &event.args)?;
        Ok(true)
    }
    pub fn timer_function(&self, name: &'static str) -> V {
        self.function(
            name,
            |cx, env, _, args| {
                let a = arg(args, 0);
                let name = cx.text(env[0]);
                let mut hooks = cx.hooks.borrow_mut();
                if matches!(
                    name.as_str(),
                    "clearTimeout" | "clearInterval" | "cancelAnimationFrame"
                ) {
                    hooks.timers.retain(|t| t.id != cx.number(a) as u64);
                    return Ok(V::Undefined);
                }
                if !cx.is_function(a) {
                    return Err("Expected a compiled function as timer callback".into());
                }
                if name == "queueMicrotask" {
                    return cx.enqueue(a, vec![]);
                }
                let raf = name == "requestAnimationFrame";
                let ms = if raf {
                    16
                } else {
                    cx.number(arg(args, 1)) as u64
                };
                let when = cx.now.get().saturating_add(ms);
                let interval = if name == "setInterval" {
                    Some(ms.max(1))
                } else {
                    None
                };
                hooks.next_timer += 1;
                let id = hooks.next_timer;
                if hooks.timers.len() >= 65536 {
                    return Err("Too many pending timers".into());
                }
                hooks.timers.push(Timer {
                    id,
                    when,
                    interval,
                    callback: a,
                    args: if raf {
                        vec![V::Num(when as f64)]
                    } else {
                        args.iter().skip(2).copied().collect()
                    },
                });
                Ok(V::Num(id as f64))
            },
            &[V::Lit(name)],
        )
    }

    /// Built-in imports are linked to Rust entry points by the source compiler.
    pub fn react(&self, name: &'static str) -> V {
        match name {
            "Fragment" | "StrictMode" | "Suspense" => V::Null,
            "Component" | "PureComponent" => V::Lit(name),
            "useState" => self.function(
                name,
                |cx, _, _, args| cx.state("useState", arg(args, 0), V::Undefined, V::Undefined),
                &[],
            ),
            "useReducer" => self.function(
                name,
                |cx, _, _, args| cx.state("useReducer", arg(args, 1), arg(args, 0), arg(args, 2)),
                &[],
            ),
            "Children" => self.children_api(),
            "createRef" => self.function(
                name,
                |cx, _, _, _| Ok(cx.object(&[("current", V::Null)])),
                &[],
            ),
            "useImperativeHandle" => self.function(
                name,
                |cx, _, _, args| cx.imperative_handle(arg(args, 0), arg(args, 1), arg(args, 2)),
                &[],
            ),
            "useRef" => self.function(
                name,
                |cx, _, _, args| cx.once("useRef", || Ok(cx.object(&[("current", arg(args, 0))]))),
                &[],
            ),
            "useCallback" | "useMemo" => self.function(
                name,
                |cx, env, _, args| {
                    let V::Lit(kind) = env[0] else { unreachable!() };
                    cx.memo(kind, arg(args, 0), arg(args, 1))
                },
                &[V::Lit(name)],
            ),
            "useEffect" | "useLayoutEffect" | "useInsertionEffect" => self.function(
                name,
                |cx, env, _, args| {
                    let V::Lit(kind) = env[0] else { unreachable!() };
                    cx.memo(kind, arg(args, 0), arg(args, 1))?;
                    Ok(V::Undefined)
                },
                &[V::Lit(name)],
            ),
            "useId" => self.function(
                name,
                |cx, _, _, _| {
                    cx.once("useId", || {
                        let hooks = cx.hooks.borrow();
                        let id = hooks.path.bytes().fold(0xcbf29ce484222325u64, |v, b| {
                            (v ^ u64::from(b)).wrapping_mul(0x100000001b3)
                        });
                        Ok(cx.string(format!("ink-{id:x}-{}", hooks.index)))
                    })
                },
                &[],
            ),
            "memo" | "forwardRef" => self.function(name, |_, _, _, args| Ok(arg(args, 0)), &[]),
            "startTransition" => self.function(
                name,
                |cx, _, _, args| cx.call(arg(args, 0), V::Undefined, &[]),
                &[],
            ),
            "createContext" => self.function(
                name,
                |cx, _, _, args| {
                    let ctx = cx.object(&[("defaultValue", arg(args, 0))]);
                    cx.set(ctx, "Provider", ctx)?;
                    let consumer = cx.function(
                        "Context.Consumer",
                        |cx, env, _, args| {
                            let render = cx.get(arg(args, 0), "children")?;
                            let value = cx.call(cx.react("useContext"), V::Undefined, &[env[0]])?;
                            cx.call(render, V::Undefined, &[value])
                        },
                        &[ctx],
                    );
                    cx.set(ctx, "Consumer", consumer)?;
                    Ok(ctx)
                },
                &[],
            ),
            "useContext" | "use" => self.function(
                name,
                |cx, _, _, args| {
                    let id = arg(args, 0);
                    let h = cx.hooks.borrow();
                    if let Some((_, value)) = h.context.iter().rev().find(|(c, _)| *c == id) {
                        return Ok(*value);
                    }
                    cx.get(id, "defaultValue")
                },
                &[],
            ),
            "isValidElement" => self.function(
                name,
                |cx, _, _, args| {
                    Ok(V::Bool(matches!(
                        cx.data(arg(args, 0)),
                        Some(Data::Element { .. })
                    )))
                },
                &[],
            ),
            "jsx" | "jsxs" | "jsxDEV" => self.function(
                name,
                |cx, _, _, args| {
                    let props = cx.spread(cx.object(&[]), arg(args, 1), &[])?;
                    if !arg(args, 2).missing() && cx.get(props, "key")?.missing() {
                        cx.set(props, "key", arg(args, 2))?;
                    }
                    Ok(cx.component(arg(args, 0), props))
                },
                &[],
            ),
            "createElement" | "cloneElement" => self.function(
                name,
                |cx, env, _, args| {
                    let props = cx.object(&[]);
                    let tag = if env[0] == V::Lit("cloneElement") {
                        let Some(Data::Element {
                            tag,
                            props: old,
                            key,
                        }) = cx.data(arg(args, 0))
                        else {
                            return Err("Expected an element to clone".into());
                        };
                        cx.spread(props, old, &[])?;
                        let config = arg(args, 1);
                        if !config.nullish() {
                            let skip: &[&str] = if cx.get(config, "ref")?.missing() {
                                &["ref"]
                            } else {
                                &[]
                            };
                            cx.spread(props, config, skip)?;
                        }
                        if !key.nullish() && cx.get(props, "key")?.missing() {
                            cx.set(props, "key", key)?;
                        }
                        tag
                    } else {
                        cx.spread(props, arg(args, 1), &[])?;
                        arg(args, 0)
                    };
                    if args.len() > 2 {
                        cx.set(
                            props,
                            "children",
                            if args.len() == 3 {
                                args[2]
                            } else {
                                cx.array(args[2..].to_vec())
                            },
                        )?;
                    }
                    Ok(cx.component(tag, props))
                },
                &[V::Lit(name)],
            ),
            _ => V::Undefined,
        }
    }
    pub fn framework(&self) -> V {
        let obj = self.object(&[]);
        for name in [
            "Component",
            "PureComponent",
            "Fragment",
            "StrictMode",
            "Suspense",
            "useState",
            "useReducer",
            "useRef",
            "createRef",
            "useImperativeHandle",
            "Children",
            "useMemo",
            "useCallback",
            "useEffect",
            "useLayoutEffect",
            "useInsertionEffect",
            "useId",
            "memo",
            "forwardRef",
            "startTransition",
            "createContext",
            "useContext",
            "use",
            "isValidElement",
            "createElement",
            "cloneElement",
        ] {
            self.set(obj, name, self.react(name)).expect("namespace");
        }
        obj
    }
}
