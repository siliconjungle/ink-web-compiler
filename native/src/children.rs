//! React element traversal is deliberately shallower than document expansion.
//! Lists are transparent. Components and fragments count as a single element,
//! even if rendering that element would produce another list.
use crate::{Cx, Result, V, arg, value::Data};

fn position(mut index: usize) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((index % 36) as u32, 36).unwrap());
        index /= 36;
        if index == 0 {
            return digits.into_iter().rev().collect();
        }
    }
}

fn key_prefix(text: &str) -> String {
    let mut prefix = String::new();
    let mut slash = false;
    for c in text.chars() {
        if c != '/' && slash {
            prefix.push('/');
        }
        slash = c == '/';
        prefix.push(c);
    }
    if slash {
        prefix.push('/');
    }
    prefix.push('/');
    prefix
}

impl Cx {
    fn child_key(&self, v: V) -> V {
        if let Some(Data::Element { key, .. }) = self.data(v) {
            key
        } else {
            V::Null
        }
    }

    fn visit_children(
        &self,
        v: V,
        parent: &str,
        index: usize,
        depth: usize,
        visit: &mut dyn FnMut(V, &str) -> Result<()>,
    ) -> Result<()> {
        self.tick()?;
        if depth > 128 {
            return Err("Maximum nested children depth exceeded".into());
        }
        let data = self.data(v);
        let mut path = if parent.is_empty() {
            ".".to_string()
        } else {
            format!("{parent}:")
        };
        if let Some(Data::Element { key, .. }) = data
            && !key.nullish()
        {
            path.push('$');
            path.push_str(&self.text(key).replace('=', "=0").replace(':', "=2"));
        } else {
            path.push_str(&position(index));
        }
        match data {
            Some(Data::Array(_) | Data::Keyed(_) | Data::Cursor(_)) => {
                let prefix = if depth == 0 { "" } else { &path };
                for (i, item) in self.iter(v)?.enumerate() {
                    self.visit_children(item, prefix, i, depth + 1, visit)?;
                }
                Ok(())
            }
            Some(Data::Function { .. }) => Ok(()),
            Some(Data::Element { .. } | Data::Text(_)) => visit(v, &path),
            Some(_) => Err("Objects are not valid as children".into()),
            None => visit(
                if v.nullish() || matches!(v, V::Bool(_)) {
                    V::Null
                } else {
                    v
                },
                &path,
            ),
        }
    }

    fn rekey(&self, v: V, path: String) -> V {
        if let Some(Data::Element { tag, props, .. }) = self.data(v) {
            self.alloc(Data::Element {
                tag,
                props,
                key: self.string(path),
            })
        } else {
            v
        }
    }

    fn children_call(&self, op: &str, args: &[V]) -> Result<V> {
        let children = arg(args, 0);
        if op == "only" {
            if !matches!(self.data(children), Some(Data::Element { .. })) {
                return Err("Children.only expected a single element".into());
            }
            return Ok(children);
        }
        if op == "map" && children.nullish() {
            return Ok(children);
        }
        let mut output = Vec::new();
        let mut count = 0usize;
        if !children.nullish() {
            self.visit_children(children, "", 0, 0, &mut |child, path| {
                let index = count;
                count += 1;
                if op == "count" {
                    return Ok(());
                }
                let item = if op == "toArray" {
                    child
                } else {
                    self.call(arg(args, 1), arg(args, 2), &[child, V::Num(index as f64)])?
                };
                if op == "forEach" || item.nullish() {
                    return Ok(());
                }
                if matches!(self.data(item), Some(Data::Array(_))) {
                    let prefix = key_prefix(path);
                    self.visit_children(item, "", 0, 0, &mut |nested, child_path| {
                        if !nested.nullish() {
                            output.push(self.rekey(nested, format!("{prefix}{child_path}")));
                        }
                        Ok(())
                    })?;
                } else {
                    let key = self.child_key(item);
                    let prefix = if !key.nullish() && !self.equal(key, self.child_key(child)) {
                        key_prefix(&self.text(key))
                    } else {
                        String::new()
                    };
                    output.push(self.rekey(item, format!("{prefix}{path}")));
                }
                Ok(())
            })?;
        }
        Ok(match op {
            "count" => V::Num(count as f64),
            "forEach" => V::Undefined,
            _ => self.array(output),
        })
    }

    pub(crate) fn children_api(&self) -> V {
        let api = self.object(&[]);
        for op in ["only", "count", "forEach", "toArray", "map"] {
            let f = self.function(
                op,
                |cx, env, _, args| {
                    let V::Lit(op) = env[0] else { unreachable!() };
                    cx.children_call(op, args)
                },
                &[V::Lit(op)],
            );
            self.set(api, op, f).expect("children namespace");
        }
        api
    }

    pub(crate) fn imperative_handle(&self, reference: V, create: V, deps: V) -> Result<V> {
        let attach = self.function(
            "attachHandle",
            |cx, env, _, _| {
                let reference = env[0];
                if reference.nullish() {
                    return Ok(V::Undefined);
                }
                let handle = cx.call(env[1], V::Undefined, &[])?;
                if cx.is_function(reference) {
                    let cleanup = cx.call(reference, V::Undefined, &[handle])?;
                    if cx.is_function(cleanup) {
                        return Ok(cleanup);
                    }
                } else {
                    cx.apply_ref(reference, handle)?;
                }
                Ok(cx.function(
                    "releaseHandle",
                    |cx, env, _, _| {
                        cx.apply_ref(env[0], V::Null)?;
                        Ok(V::Undefined)
                    },
                    &[reference],
                ))
            },
            &[reference, create],
        );
        let deps = if deps.nullish() {
            V::Undefined
        } else {
            let mut values = self.values(deps)?;
            values.push(reference);
            self.array(values)
        };
        self.memo("useEffect", attach, deps)?;
        Ok(V::Undefined)
    }
}
