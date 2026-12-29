//! Native promises and the per-view microtask checkpoint. A pending promise
//! retains both continuations of each reaction. Settlement moves just the
//! chosen continuations into the same FIFO as queueMicrotask.
use crate::{Cx, Result, V, arg, value::Data};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    rc::Rc,
};

pub(crate) enum State {
    Pending(Vec<[V; 2]>),
    Done { rejected: bool, value: V },
}

impl State {
    pub(crate) fn roots(&self, roots: &mut Vec<V>) {
        match self {
            Self::Pending(pairs) => roots.extend(pairs.iter().flatten().copied()),
            Self::Done { value, .. } => roots.push(*value),
        }
    }
}

#[derive(Default)]
pub(crate) struct Jobs {
    queue: RefCell<VecDeque<(V, Vec<V>)>>,
    constructor: Cell<V>,
}

impl Jobs {
    pub(crate) fn roots(&self, roots: &mut Vec<V>) {
        roots.push(self.constructor.get());
        for (f, args) in self.queue.borrow().iter() {
            roots.push(*f);
            roots.extend_from_slice(args);
        }
    }
}

impl Cx {
    pub(crate) fn enqueue(&self, f: V, args: Vec<V>) -> Result<V> {
        let mut queue = self.jobs.queue.borrow_mut();
        if queue.len() >= 65_536 {
            return Err("Too many queued microtasks".into());
        }
        queue.push_back((f, args));
        Ok(V::Undefined)
    }
    pub(crate) fn drain_jobs(&self) -> Result<()> {
        for _ in 0..65_536 {
            let Some((f, args)) = self.jobs.queue.borrow_mut().pop_front() else {
                return Ok(());
            };
            self.call(f, V::Undefined, &args)?;
        }
        if self.jobs.queue.borrow().is_empty() {
            return Ok(());
        }
        Err("View exceeded the microtask budget".into())
    }
    pub(crate) fn pending(&self) -> V {
        self.alloc(Data::Promise(Rc::new(RefCell::new(State::Pending(
            Vec::new(),
        )))))
    }
    pub(crate) fn react_to(&self, promise: V, pair: [V; 2]) -> Result<()> {
        let Some(Data::Promise(state)) = self.data(promise) else {
            return Err("Expected a Promise receiver".into());
        };
        match &mut *state.borrow_mut() {
            State::Pending(pairs) => pairs.push(pair),
            State::Done { rejected, value } => {
                self.enqueue(pair[usize::from(*rejected)], vec![*value])?;
            }
        };
        Ok(())
    }
    fn settle(&self, promise: V, rejected: bool, value: V) -> Result<V> {
        let Some(Data::Promise(cell)) = self.data(promise) else {
            unreachable!()
        };
        let mut state = cell.borrow_mut();
        if let State::Pending(pairs) = &mut *state {
            for pair in std::mem::take(pairs) {
                self.enqueue(pair[usize::from(rejected)], vec![value])?;
            }
            *state = State::Done { rejected, value };
        }
        Ok(V::Undefined)
    }
    // ECMA-262 CreateResolvingFunctions. Resolve locks both functions even
    // while the chosen value is a thenable that has yet to settle.
    fn resolvers(&self, promise: V) -> [V; 2] {
        let slot = self.binding();
        self.write(slot, promise);
        [false, true].map(|reject| {
            self.function(
                if reject { "reject" } else { "resolve" },
                |cx, env, _, args| {
                    let dest = cx.read(env[0]);
                    if dest.missing() {
                        return Ok(V::Undefined);
                    }
                    cx.write(env[0], V::Undefined);
                    let value = arg(args, 0);
                    if cx.truth(env[1]) {
                        cx.settle(dest, true, value)
                    } else {
                        cx.resolve_into(dest, value)
                    }
                },
                &[slot, V::Bool(reject)],
            )
        })
    }
    fn executor(&self, promise: V, f: V, receiver: V) -> Result<V> {
        let pair = self.resolvers(promise);
        if let Err(e) = self.call(f, receiver, &pair) {
            self.call(pair[1], V::Undefined, &[self.catch(e)?])?;
        }
        Ok(V::Undefined)
    }
    pub fn new_promise(&self, executor: V) -> Result<V> {
        if !self.is_function(executor) {
            return Err("Promise executor must be a function".into());
        }
        let p = self.pending();
        self.executor(p, executor, V::Undefined)?;
        Ok(p)
    }
    fn resolve_into(&self, dest: V, value: V) -> Result<V> {
        if dest == value {
            return self.settle(
                dest,
                true,
                self.error("TypeError", V::Lit("Cannot resolve a promise with itself")),
            );
        }
        if matches!(self.ty(value), "object" | "function") && !value.nullish() {
            let then = match self.get(value, "then") {
                Ok(f) => f,
                Err(e) => return self.settle(dest, true, self.catch(e)?),
            };
            if self.is_function(then) {
                let job = self.function(
                    "adopt",
                    |cx, env, _, _| cx.executor(env[0], env[1], env[2]),
                    &[dest, then, value],
                );
                return self.enqueue(job, vec![]);
            }
        }
        self.settle(dest, false, value)
    }
    pub(crate) fn resolved(&self, value: V) -> Result<V> {
        if matches!(self.data(value), Some(Data::Promise(_))) {
            return Ok(value);
        }
        let p = self.pending();
        self.resolve_into(p, value)?;
        Ok(p)
    }
    pub(crate) fn complete(&self, dest: V, result: Result<V>) -> Result<V> {
        match result {
            Ok(value) => self.resolve_into(dest, value),
            Err(e) => self.settle(dest, true, self.catch(e)?),
        }
    }
    fn then(&self, source: V, ok: V, err: V) -> Result<V> {
        let out = self.pending();
        let pair = [(false, ok), (true, err)].map(|(reject, f)| {
            self.function(
                "reaction",
                |cx, env, _, args| {
                    let [out, f, reject] = *env else {
                        unreachable!()
                    };
                    if cx.is_function(f) {
                        cx.complete(out, cx.call(f, V::Undefined, args))
                    } else if cx.truth(reject) {
                        cx.settle(out, true, arg(args, 0))
                    } else {
                        cx.resolve_into(out, arg(args, 0))
                    }
                },
                &[out, f, V::Bool(reject)],
            )
        });
        self.react_to(source, pair)?;
        Ok(out)
    }
    fn promise_finally(&self, source: V, callback: V) -> Result<V> {
        if !self.is_function(callback) {
            return self.then(source, V::Undefined, V::Undefined);
        }
        let [ok, err] = [false, true].map(|reject| {
            self.function(
                "finally",
                |cx, env, _, args| {
                    let cleanup = cx.resolved(cx.call(env[0], V::Undefined, &[])?)?;
                    let resume = cx.function(
                        "resume",
                        |cx, env, _, _| {
                            if cx.truth(env[0]) {
                                Err(cx.raise(env[1]))
                            } else {
                                Ok(env[1])
                            }
                        },
                        &[env[1], arg(args, 0)],
                    );
                    cx.then(cleanup, resume, V::Undefined)
                },
                &[callback, V::Bool(reject)],
            )
        });
        self.then(source, ok, err)
    }

    fn aggregate_error(&self, errors: V) -> V {
        self.alloc(Data::Error {
            name: "AggregateError",
            message: V::Lit("All promises were rejected"),
            errors,
        })
    }
    fn combine(&self, method: V, input: V) -> Result<V> {
        let dest = self.pending();
        let iter = match self.iter(input) {
            Ok(it) => it,
            Err(e) => {
                self.settle(dest, true, self.catch(e)?)?;
                return Ok(dest);
            }
        };
        let values = self.array(vec![]);
        let remaining = self.binding();
        let mut count = 0;
        for value in iter {
            self.tick()?;
            let index = V::Num(count as f64);
            count += 1;
            let input = self.resolved(value)?;
            let pair = [false, true].map(|rejected| {
                self.function(
                    "combine",
                    |cx, env, _, args| {
                        let [method, dest, values, remaining, index, rejected] = *env else {
                            unreachable!()
                        };
                        let reject = cx.truth(rejected);
                        let item = arg(args, 0);
                        if method == V::Lit("race")
                            || (reject && method == V::Lit("all"))
                            || (!reject && method == V::Lit("any"))
                        {
                            return cx.settle(dest, reject, item);
                        }
                        let entry = if method == V::Lit("allSettled") {
                            if reject {
                                cx.object(&[("status", V::Lit("rejected")), ("reason", item)])
                            } else {
                                cx.object(&[("status", V::Lit("fulfilled")), ("value", item)])
                            }
                        } else {
                            item
                        };
                        cx.set(values, &cx.text(index), entry)?;
                        let left = cx.number(cx.read(remaining)) - 1.;
                        cx.write(remaining, V::Num(left));
                        if left > 0. {
                            return Ok(V::Undefined);
                        }
                        if method == V::Lit("any") {
                            cx.settle(dest, true, cx.aggregate_error(values))
                        } else {
                            cx.settle(dest, false, values)
                        }
                    },
                    &[method, dest, values, remaining, index, V::Bool(rejected)],
                )
            });
            self.react_to(input, pair)?;
        }
        self.write(remaining, V::Num(count as f64));
        if count == 0 && method != V::Lit("race") {
            if method == V::Lit("any") {
                self.settle(dest, true, self.aggregate_error(values))?;
            } else {
                self.settle(dest, false, values)?;
            }
        }
        Ok(dest)
    }
    pub(crate) fn promise_field(&self, name: &str) -> Result<V> {
        let ctor = self.promise_constructor();
        if name == "constructor" {
            return Ok(ctor);
        }
        self.get(self.get(ctor, "prototype")?, name)
    }
    pub(crate) fn promise_constructor(&self) -> V {
        let ready = self.jobs.constructor.get();
        if !ready.missing() {
            return ready;
        }
        let ctor = self.function(
            "Promise",
            |_, _, _, _| Err("Promise constructor needs new".into()),
            &[],
        );
        let prototype = self.object(&[("constructor", ctor)]);
        for name in ["then", "catch", "finally"] {
            let f = self.function(
                name,
                |cx, env, receiver, args| {
                    let callback = arg(args, 0);
                    match env[0] {
                        V::Lit("then") => cx.then(receiver, callback, arg(args, 1)),
                        V::Lit("catch") => cx.then(receiver, V::Undefined, callback),
                        _ => cx.promise_finally(receiver, callback),
                    }
                },
                &[V::Lit(name)],
            );
            self.set(prototype, name, f).expect("Promise prototype");
        }
        self.set(ctor, "prototype", prototype)
            .expect("Promise constructor");
        for name in [
            "resolve",
            "reject",
            "try",
            "withResolvers",
            "all",
            "allSettled",
            "any",
            "race",
        ] {
            let f = self.function(
                name,
                |cx, env, receiver, args| {
                    if receiver != cx.jobs.constructor.get() {
                        return Err("Expected the Promise constructor".into());
                    }
                    let first = arg(args, 0);
                    match env[0] {
                        V::Lit("resolve") => cx.resolved(first),
                        V::Lit("reject") => {
                            let p = cx.pending();
                            cx.settle(p, true, first)?;
                            Ok(p)
                        }
                        V::Lit("try") => {
                            let p = cx.pending();
                            cx.complete(
                                p,
                                cx.call(first, V::Undefined, args.get(1..).unwrap_or_default()),
                            )?;
                            Ok(p)
                        }
                        V::Lit("withResolvers") => {
                            let p = cx.pending();
                            let [ok, err] = cx.resolvers(p);
                            Ok(cx.object(&[("promise", p), ("resolve", ok), ("reject", err)]))
                        }
                        method => cx.combine(method, first),
                    }
                },
                &[V::Lit(name)],
            );
            self.set(ctor, name, f).expect("Promise constructor");
        }
        self.jobs.constructor.set(ctor);
        ctor
    }
}
