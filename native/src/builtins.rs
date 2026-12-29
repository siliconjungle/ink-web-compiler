//! Standard operations that are available to compiled component functions.
use crate::{Cx, Result, V, arg, value::Data};

impl Cx {
    fn json_value(&self, v: &serde_json::Value) -> Result<V> {
        use serde_json::Value as Json;
        Ok(match v {
            Json::Null => V::Null,
            Json::Bool(flag) => V::Bool(*flag),
            Json::Number(x) => V::Num(x.as_f64().ok_or("Invalid JSON number")?),
            Json::String(s) => self.string(s),
            Json::Array(a) => self.array(
                a.iter()
                    .map(|v| self.json_value(v))
                    .collect::<Result<_>>()?,
            ),
            Json::Object(o) => {
                let obj = self.object(&[]);
                for (k, v) in o {
                    self.set(obj, k, self.json_value(v)?)?;
                }
                obj
            }
        })
    }
    fn encode_json(&self, v: V, seen: &mut Vec<V>) -> Result<String> {
        if seen.contains(&v) || seen.len() >= 128 {
            return Err("Circular or excessively deep JSON".into());
        }
        if v.nullish() || matches!(v,V::Num(n) if !n.is_finite()) || self.is_function(v) {
            return Ok("null".into());
        }
        if self.is_string(v) {
            return Ok(serde_json::to_string(&self.text(v))?);
        }
        if matches!(v, V::Bool(_) | V::Num(_)) {
            return Ok(self.text(v));
        }
        seen.push(v);
        let array = matches!(self.data(v), Some(Data::Array(_)));
        let mut parts = vec![];
        for (k, val) in self.entries(v) {
            if array {
                parts.push(self.encode_json(val, seen)?)
            } else if !val.missing() && !self.is_function(val) {
                parts.push(format!(
                    "{}:{}",
                    serde_json::to_string(&k)?,
                    self.encode_json(val, seen)?
                ))
            }
        }
        seen.pop();
        let body = parts.join(",");
        if array {
            Ok(format!("[{body}]"))
        } else {
            Ok(format!("{{{body}}}"))
        }
    }
    pub fn builtin(&self, name: &'static str) -> V {
        match name {
            "Promise" => self.promise_constructor(),
            "setTimeout"
            | "setInterval"
            | "clearTimeout"
            | "clearInterval"
            | "requestAnimationFrame"
            | "cancelAnimationFrame"
            | "queueMicrotask" => self.timer_function(name),
            "Math" => self.object(&[
                ("PI", V::Num(std::f64::consts::PI)),
                ("E", V::Num(std::f64::consts::E)),
                ("SQRT2", V::Num(std::f64::consts::SQRT_2)),
                ("LN2", V::Num(std::f64::consts::LN_2)),
                ("__inkIntrinsic", V::Lit(name)),
            ]),
            "Date" | "performance" | "JSON" | "console" => {
                self.object(&[("__inkIntrinsic", V::Lit(name))])
            }
            "window" => {
                let window = self.object(&[
                    ("Promise", self.promise_constructor()),
                    ("innerWidth", V::Num(self.width.get() as f64)),
                    ("innerHeight", V::Num(self.height.get() as f64)),
                ]);
                for timer in [
                    "setTimeout",
                    "setInterval",
                    "clearTimeout",
                    "clearInterval",
                    "requestAnimationFrame",
                    "cancelAnimationFrame",
                    "queueMicrotask",
                ] {
                    self.set(window, timer, self.timer_function(timer))
                        .expect("window");
                }
                window
            }
            _ => self.function(
                name,
                |cx, env, _, args| {
                    let a = arg(args, 0);
                    match env[0] {
                        V::Lit("Map" | "Set") => Err("Collection constructor needs new".into()),
                        V::Lit("Array") => {
                            if let [V::Num(n)] = args {
                                if n.fract() != 0. || !(0.0..=16_000_000.0).contains(n) {
                                    return Err("Invalid array length".into());
                                }
                                Ok(cx.array(vec![V::Undefined; *n as usize]))
                            } else {
                                Ok(cx.array(args.to_vec()))
                            }
                        }
                        V::Lit("Object") => Ok(if a.nullish() { cx.object(&[]) } else { a }),
                        V::Lit("Number") => {
                            Ok(V::Num(if args.is_empty() { 0. } else { cx.number(a) }))
                        }
                        V::Lit("Boolean") => Ok(V::Bool(cx.truth(a))),
                        V::Lit("String") => Ok(if args.is_empty() {
                            V::Lit("")
                        } else {
                            cx.string(cx.text(a))
                        }),
                        V::Lit("isFinite") => Ok(V::Bool(cx.number(a).is_finite())),
                        V::Lit("isNaN") => Ok(V::Bool(cx.number(a).is_nan())),
                        V::Lit("parseInt") => Ok(V::Num(cx.parse_int(a, arg(args, 1)))),
                        V::Lit("parseFloat") => Ok(V::Num(cx.parse_float(a))),
                        V::Lit("AggregateError") => {
                            let errors = cx.array(cx.iter(a)?.collect());
                            let message = arg(args, 1);
                            Ok(cx.alloc(Data::Error {
                                name: "AggregateError",
                                message: if message.missing() {
                                    V::Lit("")
                                } else {
                                    cx.string(cx.text(message))
                                },
                                errors,
                            }))
                        }
                        V::Lit(kind @ ("Error" | "TypeError" | "RangeError")) => {
                            Ok(cx.error(kind, a))
                        }
                        _ => Err(format!("Unknown intrinsic {}", cx.text(env[0])).into()),
                    }
                },
                &[V::Lit(name)],
            ),
        }
    }
    fn parse_int(&self, v: V, radix: V) -> f64 {
        let text = self.text(v);
        let mut s = text.trim_start();
        let sign = if s.starts_with('-') { -1. } else { 1. };
        if s.starts_with(['+', '-']) {
            s = &s[1..]
        }
        let mut r = self.i32(radix);
        if (r == 0 || r == 16) && (s.starts_with("0x") || s.starts_with("0X")) {
            r = 16;
            s = &s[2..]
        }
        if r == 0 {
            r = 10
        }
        if !(2..=36).contains(&r) {
            return f64::NAN;
        }
        let mut n = f64::NAN;
        for c in s.chars() {
            let Some(digit) = c.to_digit(r as u32) else {
                break;
            };
            n = if n.is_nan() {
                f64::from(digit)
            } else {
                n * f64::from(r) + f64::from(digit)
            };
        }
        n * sign
    }
    fn parse_float(&self, v: V) -> f64 {
        let text = self.text(v);
        let s = text.trim_start();
        if s.starts_with("Infinity") || s.starts_with("+Infinity") {
            return f64::INFINITY;
        }
        if s.starts_with("-Infinity") {
            return f64::NEG_INFINITY;
        }
        let p = s
            .as_bytes()
            .iter()
            .take_while(|&&c| c.is_ascii_digit() || b".+-eE".contains(&c))
            .count();
        for n in (1..=p.min(4096)).rev() {
            if let Ok(v) = s[..n].parse::<f64>() {
                return v;
            }
        }
        f64::NAN
    }
    pub(crate) fn static_method(&self, namespace: &str, key: &str, args: &[V]) -> Result<V> {
        let a = arg(args, 0);
        let b = arg(args, 1);
        let num = |v| self.number(v);
        let v = match (namespace, key) {
            ("Math", _) => {
                let x = num(a);
                let y = num(b);
                V::Num(match key {
                    "abs" => x.abs(),
                    "ceil" => x.ceil(),
                    "floor" => x.floor(),
                    "trunc" => x.trunc(),
                    "round" => {
                        if x.fract() == -0.5 {
                            x.ceil()
                        } else {
                            x.round()
                        }
                    }
                    "sign" => {
                        if x == 0. {
                            x
                        } else {
                            x.signum()
                        }
                    }
                    "sqrt" => x.sqrt(),
                    "cbrt" => x.cbrt(),
                    "pow" => x.powf(y),
                    "exp" => x.exp(),
                    "sin" => x.sin(),
                    "cos" => x.cos(),
                    "tan" => x.tan(),
                    "asin" => x.asin(),
                    "acos" => x.acos(),
                    "atan" => x.atan(),
                    "atan2" => x.atan2(y),
                    "log" => x.ln(),
                    "log2" => x.log2(),
                    "log10" => x.log10(),
                    "hypot" => args.iter().fold(0f64, |r, v| r.hypot(num(*v))),
                    "min" | "max" => {
                        let max = key == "max";
                        let mut value = if max {
                            f64::NEG_INFINITY
                        } else {
                            f64::INFINITY
                        };
                        for &val in args {
                            let n = num(val);
                            if n.is_nan() {
                                return Ok(V::Num(f64::NAN));
                            }
                            value = if max { value.max(n) } else { value.min(n) };
                        }
                        value
                    }
                    _ => return Err(format!("Unsupported Math.{key}").into()),
                })
            }
            ("Map" | "Object", "groupBy") => self.group_by(namespace == "Map", a, b)?,
            ("Array", "isArray") => V::Bool(matches!(self.data(a), Some(Data::Array(_)))),
            ("Array", "of") => self.array(args.to_vec()),
            ("Array", "from") => {
                let mut result = if let Some(Data::Object(_)) = self.data(a) {
                    let length = num(self.get(a, "length")?) as usize;
                    if length > 16_000_000 {
                        return Err("Excessive array length".into());
                    }
                    (0..length)
                        .map(|i| self.get(a, &i.to_string()))
                        .collect::<Result<Vec<_>>>()?
                } else {
                    self.values(a)?
                };
                if !b.missing() {
                    for (i, v) in result.iter_mut().enumerate() {
                        *v = self.call(b, arg(args, 2), &[*v, V::Num(i as f64)])?
                    }
                }
                self.array(result)
            }
            ("Object", "entries" | "keys" | "values") => self.array(
                self.entries(a)
                    .into_iter()
                    .map(|(k, v)| match key {
                        "entries" => self.array(vec![self.string(k), v]),
                        "keys" => self.string(k),
                        _ => v,
                    })
                    .collect(),
            ),
            ("Object", "assign") => {
                for &source in args.iter().skip(1) {
                    self.spread(a, source, &[])?;
                }
                a
            }
            ("Object", "fromEntries") => {
                let out = self.object(&[]);
                for item in self.values(a)? {
                    self.set(out, &self.text(self.get(item, "0")?), self.get(item, "1")?)?;
                }
                out
            }
            ("Object", "hasOwn") => V::Bool(self.has(a, &self.text(b))),
            ("Object", "is") => V::Bool(self.same(a, b)),
            ("Number", "isInteger") => V::Bool(matches!(a,V::Num(n) if n.fract()==0.)),
            ("Number", "isFinite") => V::Bool(matches!(a,V::Num(n) if n.is_finite())),
            ("Number", "isNaN") => V::Bool(matches!(a,V::Num(n) if n.is_nan())),
            ("Number", "parseInt") => V::Num(self.parse_int(a, b)),
            ("Number", "parseFloat") => V::Num(self.parse_float(a)),
            ("String", "fromCharCode") => self.string(String::from_utf16_lossy(
                &args.iter().map(|v| self.i32(*v) as u16).collect::<Vec<_>>(),
            )),
            ("String", "fromCodePoint") => {
                let mut s = String::new();
                for &v in args {
                    s.push(char::from_u32(num(v) as u32).ok_or("Invalid Unicode scalar")?);
                }
                self.string(s)
            }
            ("performance" | "Date", "now") => V::Num(self.now.get() as f64),
            ("JSON", "parse") => self.json_value(&serde_json::from_str(&self.text(a))?)?,
            ("JSON", "stringify") => {
                if !b.nullish() || !arg(args, 2).nullish() {
                    return Err("JSON format options are unsupported".into());
                }
                if a.missing() || self.is_function(a) {
                    V::Undefined
                } else {
                    self.string(self.encode_json(a, &mut Vec::new())?)
                }
            }
            ("console", "info" | "log" | "warn" | "error" | "debug") => {
                eprintln!(
                    "{}",
                    args.iter()
                        .copied()
                        .map(|x| self.text(x))
                        .collect::<Vec<_>>()
                        .join(" ")
                );
                V::Undefined
            }
            _ => return Err(format!("Unsupported {namespace}.{key}").into()),
        };
        Ok(v)
    }
}
