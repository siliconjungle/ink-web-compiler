//! Class components use the same keyed lifetime and update boundary as
//! function components. The compiler emits the constructor and all methods
//! as ordinary Rust functions. State changes are queued until rendering.
use crate::{Cx, Result, V, arg, value::Data};

impl Cx {
    pub fn class_component(&self, name: &'static str, base: V, init: V) -> Result<V> {
        if !matches!(base, V::Lit("Component" | "PureComponent")) {
            return Err(format!("{name} must extend Component or PureComponent").into());
        }
        let binding = self.binding();
        let class = self.function(
            name,
            |cx, env, _, args| {
                let class = cx.read(env[0]);
                let props = arg(args, 0);
                let context_type = cx.get(class, "contextType")?;
                let context = if context_type.nullish() {
                    V::Undefined
                } else {
                    cx.call(cx.react("useContext"), V::Undefined, &[context_type])?
                };
                cx.class_render(class, env[1], env[2], props, context)
            },
            &[binding, base, init],
        );
        self.write(binding, class);
        Ok(class)
    }

    fn class_instance(&self, class: V, init: V, props: V, context: V) -> Result<V> {
        let obj = self.object(&[
            ("constructor", class),
            ("props", props),
            ("context", context),
            ("state", V::Null),
        ]);
        let queue = self.array(vec![]);
        let cell = self.object(&[
            ("object", obj),
            ("lifecycle", V::Lit("new")),
            ("queue", queue),
        ]);
        for key in ["setState", "forceUpdate"] {
            let f = self.function(
                key,
                |cx, env, _, args| {
                    if cx.get(env[0], "lifecycle")? == V::Lit("gone") {
                        return Ok(V::Undefined);
                    }
                    let force = env[1] == V::Lit("forceUpdate");
                    let update = if force { V::Null } else { arg(args, 0) };
                    let callback = arg(args, usize::from(!force));
                    if !callback.nullish() && !cx.is_function(callback) {
                        return Err("Expected a function after the class state update".into());
                    }
                    let q = cx.get(env[0], "queue")?;
                    let entry = cx.array(vec![V::Bool(force), update, callback]);
                    cx.set(q, &cx.length(q).to_string(), entry)?;
                    cx.changed.set(true);
                    Ok(V::Undefined)
                },
                &[cell, V::Lit(key)],
            );
            self.set(obj, key, f)?;
        }
        self.call(init, obj, &[props, context])?;
        Ok(cell)
    }
    fn shallow_equal(&self, a: V, b: V) -> Result<bool> {
        if self.same(a, b) {
            return Ok(true);
        }
        if !matches!(self.data(a), Some(Data::Object(_) | Data::Array(_)))
            || !matches!(self.data(b), Some(Data::Object(_) | Data::Array(_)))
        {
            return Ok(false);
        }
        let pairs = self.entries(a);
        if pairs.len() != self.entries(b).len() {
            return Ok(false);
        }
        for (k, v) in pairs {
            if !self.has(b, &k) || !self.same(v, self.get(b, &k)?) {
                return Ok(false);
            }
        }
        Ok(true)
    }
    fn patch_state(&self, state: V, patch: V) -> Result<V> {
        if patch.nullish() {
            return Ok(state);
        }
        if !matches!(self.data(patch), Some(Data::Object(_))) {
            return Err(
                "setState expects a partial state object or a function returning one".into(),
            );
        }
        let merged = self.spread(self.object(&[]), state, &[])?;
        self.spread(merged, patch, &[])
    }

    fn class_render(&self, class: V, base: V, init: V, props: V, context: V) -> Result<V> {
        let cell = self.once("Class", || self.class_instance(class, init, props, context))?;
        let fresh = self.get(cell, "lifecycle")? == V::Lit("new");
        let obj = self.get(cell, "object")?;
        let old_props = self.get(obj, "props")?;
        let old_state = self.get(obj, "state")?;
        let mut state = old_state;
        let mut force = false;
        let mut done = Vec::new();
        let queue = self.get(cell, "queue")?;
        let updates = self.values(queue)?;
        self.replace_list(queue, vec![]);
        for action in updates {
            let update = self.values(action)?;
            force |= self.truth(update[0]);
            let patch = if self.is_function(update[1]) {
                self.call(update[1], obj, &[state, props])?
            } else {
                update[1]
            };
            state = self.patch_state(state, patch)?;
            if self.is_function(update[2]) {
                done.push(update[2])
            }
        }
        let derive = self.get(class, "getDerivedStateFromProps")?;
        if self.is_function(derive) {
            state = self.patch_state(state, self.call(derive, class, &[props, state])?)?
        }
        let should = self.get(obj, "shouldComponentUpdate")?;
        let render = if fresh || force || !self.same(self.get(obj, "context")?, context) {
            true
        } else if self.is_function(should) {
            self.truth(self.call(should, obj, &[props, state, context])?)
        } else {
            base != V::Lit("PureComponent")
                || !self.shallow_equal(old_props, props)?
                || !self.shallow_equal(old_state, state)?
        };
        self.set(obj, "props", props)?;
        self.set(obj, "state", state)?;
        self.set(obj, "context", context)?;
        if render {
            let next = self.method(obj, "render", &[])?;
            self.set(cell, "view", next)?;
        }
        let snapshot =
            if render && !fresh && self.is_function(self.get(obj, "getSnapshotBeforeUpdate")?) {
                self.method(obj, "getSnapshotBeforeUpdate", &[old_props, old_state])?
            } else {
                V::Undefined
            };
        // Install a single unmount cleanup for this keyed instance.
        let lifetime = self.function(
            "classLifetime",
            |cx, env, _, _| {
                let cleanup = cx.function(
                    "unmountClass",
                    |cx, env, _, _| {
                        cx.set(env[0], "lifecycle", V::Lit("gone"))?;
                        let stop = cx.get(env[1], "componentWillUnmount")?;
                        if cx.is_function(stop) {
                            cx.call(stop, env[1], &[])?;
                        }
                        Ok(V::Undefined)
                    },
                    env,
                );
                Ok(cleanup)
            },
            &[cell, obj],
        );
        self.memo("useEffect", lifetime, self.array(vec![]))?;
        let reference = self.get(props, "ref")?;
        let attach = self.function(
            "classRef",
            |cx, env, _, _| {
                if env[0].nullish() {
                    return Ok(V::Undefined);
                }
                cx.apply_ref(env[0], env[1])?;
                Ok(cx.function(
                    "detach",
                    |cx, env, _, _| {
                        cx.apply_ref(env[0], V::Null)?;
                        Ok(V::Undefined)
                    },
                    &[env[0]],
                ))
            },
            &[reference, obj],
        );
        self.memo("useEffect", attach, self.array(vec![reference]))?;
        let completion = self.function(
            "commitClass",
            |cx, env, _, _| {
                let obj = env[1];
                if cx.get(env[0], "lifecycle")? == V::Lit("new") {
                    cx.set(env[0], "lifecycle", V::Lit("mounted"))?;
                    let start = cx.get(obj, "componentDidMount")?;
                    if cx.is_function(start) {
                        cx.call(start, obj, &[])?;
                    }
                } else if cx.truth(env[2]) {
                    let update = cx.get(obj, "componentDidUpdate")?;
                    if cx.is_function(update) {
                        cx.call(update, obj, &env[3..6])?;
                    }
                }
                for cb in cx.values(env[6])? {
                    cx.call(cb, obj, &[])?;
                }
                Ok(V::Undefined)
            },
            &[
                cell,
                obj,
                V::Bool(render),
                old_props,
                old_state,
                snapshot,
                self.array(done),
            ],
        );
        self.memo("useEffect", completion, V::Undefined)?;
        self.get(cell, "view")
    }
}
