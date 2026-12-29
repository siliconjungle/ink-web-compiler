use crate::{Cx, Result, V, arg, value::Data};
use std::cmp::Ordering;

fn bound(n: f64, length: usize) -> usize {
    if n < 0. {
        length.saturating_sub((-n) as usize)
    } else {
        (n as usize).min(length)
    }
}
impl Cx {
    pub fn method(&self, receiver: V, key: &str, args: &[V]) -> Result<V> {
        let property = self.get(receiver, key)?;
        if !property.missing() {
            return self.call(property, receiver, args);
        }
        if let V::Lit(namespace) = self.get(receiver, "__inkIntrinsic")? {
            return self.static_method(namespace, key, args);
        }
        if let Some(Data::Function { env, name, .. }) = self.data(receiver)
            && env.first() == Some(&V::Lit(name))
            && matches!(name, "Array" | "String" | "Number" | "Object" | "Map")
        {
            return self.static_method(name, key, args);
        }
        let a = arg(args, 0);
        let b = arg(args, 1);
        let n = |x| self.number(x);
        let s = |x| self.text(x);
        let list = |x: Vec<V>| Ok(self.array(x));
        let string = |x: String| Ok(self.string(x));
        let pos = |v, l| bound(n(v), l);
        let end = |v: V, l| if v.missing() { l } else { pos(v, l) };
        let unknown = || format!("{} has no compiled method '{key}'", self.ty(receiver));
        if let Some(Data::Array(mut values)) = self.data(receiver) {
            if matches!(key, "entries" | "values" | "keys") {
                return self.cursor(receiver, key);
            }
            let size = values.len();
            let mut transformed = Vec::new();
            let mut result = V::Undefined;
            match key {
                "at" => {
                    let i = n(a).trunc() as isize;
                    let i = if i < 0 { size as isize + i } else { i };
                    return Ok(arg(&values, i as usize));
                }
                "join" | "toString" => {
                    let sep = if a.missing() { ",".to_string() } else { s(a) };
                    return string(
                        values
                            .iter()
                            .map(|v| if v.nullish() { String::new() } else { s(*v) })
                            .collect::<Vec<_>>()
                            .join(&sep),
                    );
                }
                "slice" => {
                    let start = pos(a, size);
                    return list(values[start..end(b, size).max(start)].to_vec());
                }
                "map" | "filter" | "forEach" | "flatMap" | "find" | "findIndex" | "some"
                | "every" | "findLast" | "findLastIndex" => {
                    let rev = key.starts_with("findLast");
                    for i in 0..size {
                        let i = if rev { size - 1 - i } else { i };
                        let v = self.get(receiver, &i.to_string())?;
                        let r = self.call(a, b, &[v, V::Num(i as f64), receiver])?;
                        match key {
                            "map" => transformed.push(r),
                            "filter" if self.truth(r) => transformed.push(v),
                            "flatMap" => {
                                if let Some(Data::Array(vals)) = self.data(r) {
                                    transformed.extend(vals)
                                } else {
                                    transformed.push(r)
                                }
                            }
                            "find" | "findLast" if self.truth(r) => return Ok(v),
                            "findIndex" | "findLastIndex" if self.truth(r) => {
                                return Ok(V::Num(i as f64));
                            }
                            "some" if self.truth(r) => return Ok(V::Bool(true)),
                            "every" if !self.truth(r) => return Ok(V::Bool(false)),
                            _ => (),
                        }
                    }
                    return match key {
                        "some" | "every" => Ok(V::Bool(key == "every")),
                        "findIndex" | "findLastIndex" => Ok(V::Num(-1.)),
                        "find" | "findLast" | "forEach" => Ok(V::Undefined),
                        _ => list(transformed),
                    };
                }
                "flat" => {
                    let depth = if a.missing() {
                        1
                    } else {
                        (n(a) as usize).min(128)
                    };
                    let mut pending = values
                        .into_iter()
                        .rev()
                        .map(|v| (v, depth))
                        .collect::<Vec<_>>();
                    while let Some((v, d)) = pending.pop() {
                        self.tick()?;
                        if d > 0
                            && let Some(Data::Array(inner)) = self.data(v)
                        {
                            pending.extend(inner.into_iter().rev().map(|v| (v, d - 1)));
                        } else {
                            transformed.push(v)
                        }
                    }
                    return list(transformed);
                }
                "reduce" | "reduceRight" => {
                    let mut ordered = values.into_iter().enumerate().collect::<Vec<_>>();
                    if key == "reduceRight" {
                        ordered.reverse()
                    }
                    let mut iter = ordered.into_iter();
                    let mut acc = if args.len() > 1 {
                        b
                    } else {
                        iter.next().ok_or("Empty reduce with no initial value")?.1
                    };
                    for (i, v) in iter {
                        acc = self.call(a, V::Undefined, &[acc, v, V::Num(i as f64), receiver])?
                    }
                    return Ok(acc);
                }
                "includes" | "indexOf" | "lastIndexOf" => {
                    let found = if key == "lastIndexOf" {
                        values.iter().rposition(|v| self.equal(*v, a))
                    } else {
                        values.iter().enumerate().skip(pos(b,size)).find(|(_,v)| self.equal(**v,a)
                            || key=="includes" && matches!((**v,a),(V::Num(x),V::Num(y)) if x.is_nan() && y.is_nan())).map(|(i,_)|i)
                    };
                    return Ok(if key == "includes" {
                        V::Bool(found.is_some())
                    } else {
                        V::Num(found.map_or(-1., |i| i as f64))
                    });
                }
                "concat" => {
                    for &v in args {
                        if let Some(Data::Array(items)) = self.data(v) {
                            values.extend(items)
                        } else {
                            values.push(v)
                        }
                    }
                    return list(values);
                }
                "push" => {
                    values.extend_from_slice(args);
                    result = V::Num(values.len() as f64)
                }
                "pop" => result = values.pop().unwrap_or_default(),
                "unshift" => {
                    values.splice(..0, args.iter().copied());
                    result = V::Num(values.len() as f64)
                }
                "shift" => {
                    if size > 0 {
                        result = values.remove(0)
                    }
                }
                "splice" | "toSpliced" => {
                    let start = pos(a, size);
                    let del = if args.is_empty() {
                        0
                    } else if args.len() == 1 {
                        size - start
                    } else {
                        (n(b) as usize).min(size - start)
                    };
                    let removed = values
                        .splice(start..start + del, args.iter().copied().skip(2))
                        .collect::<Vec<_>>();
                    if key == "toSpliced" {
                        return list(values);
                    }
                    result = self.array(removed)
                }
                "fill" => {
                    let start = pos(b, size);
                    values[start..end(arg(args, 2), size).max(start)].fill(a);
                    result = receiver
                }
                "reverse" | "toReversed" => {
                    values.reverse();
                    if key == "toReversed" {
                        return list(values);
                    }
                    result = receiver
                }
                "sort" | "toSorted" => {
                    let mut error = None;
                    values.sort_by(|x, y| {
                        if error.is_some() {
                            return Ordering::Equal;
                        }
                        if a.missing() {
                            return s(*x).encode_utf16().cmp(s(*y).encode_utf16());
                        }
                        match self.call(a, V::Undefined, &[*x, *y]) {
                            Ok(q) => n(q).partial_cmp(&0.).unwrap_or(Ordering::Equal),
                            Err(e) => {
                                error = Some(e);
                                Ordering::Equal
                            }
                        }
                    });
                    if let Some(err) = error {
                        return Err(err);
                    }
                    if key == "toSorted" {
                        return list(values);
                    }
                    result = receiver
                }
                _ => return Err(unknown().into()),
            }
            self.replace_list(receiver, values);
            return Ok(result);
        }
        if self.is_string(receiver) {
            let text = s(receiver);
            let bytes = || text.encode_utf16().collect::<Vec<_>>();
            let len = text.encode_utf16().count();
            let unit = |i| text.encode_utf16().nth(i);
            let sub = |i, j| String::from_utf16_lossy(&bytes()[i..j]);
            return match key {
                "toString" | "valueOf" => Ok(receiver),
                "toUpperCase" | "toLocaleUpperCase" => string(text.to_uppercase()),
                "toLowerCase" | "toLocaleLowerCase" => string(text.to_lowercase()),
                "trim" => string(text.trim().to_string()),
                "trimStart" => string(text.trim_start().to_string()),
                "trimEnd" => string(text.trim_end().to_string()),
                "includes" => Ok(V::Bool(sub((n(b) as usize).min(len), len).contains(&s(a)))),
                "startsWith" => Ok(V::Bool(
                    sub((n(b) as usize).min(len), len).starts_with(&s(a)),
                )),
                "endsWith" => Ok(V::Bool(
                    sub(
                        0,
                        if b.missing() {
                            len
                        } else {
                            (n(b) as usize).min(len)
                        },
                    )
                    .ends_with(&s(a)),
                )),
                "indexOf" | "lastIndexOf" => {
                    let i = if key == "indexOf" {
                        text.find(&s(a))
                    } else {
                        text.rfind(&s(a))
                    };
                    Ok(V::Num(
                        i.map_or(-1., |i| text[..i].encode_utf16().count() as f64),
                    ))
                }
                "charAt" | "at" | "charCodeAt" => {
                    let mut i = n(a).trunc() as isize;
                    if i < 0 && key == "at" {
                        i += len as isize
                    }
                    let ch = unit(i as usize);
                    if key == "charCodeAt" {
                        return Ok(V::Num(ch.map_or(f64::NAN, f64::from)));
                    }
                    if ch.is_none() && key == "at" {
                        return Ok(V::Undefined);
                    }
                    string(
                        ch.map(|c| String::from_utf16_lossy(&[c]))
                            .unwrap_or_default(),
                    )
                }
                "slice" => {
                    let i = pos(a, len);
                    string(sub(i, end(b, len).max(i)))
                }
                "substring" => {
                    let i = (n(a) as usize).min(len);
                    let j = if b.missing() {
                        len
                    } else {
                        (n(b) as usize).min(len)
                    };
                    string(sub(i.min(j), i.max(j)))
                }
                "split" => {
                    let max = if b.missing() {
                        usize::MAX
                    } else {
                        self.i32(b) as u32 as usize
                    };
                    if max == 0 {
                        return list(vec![]);
                    }
                    if a.missing() {
                        return list(vec![receiver]);
                    }
                    let sep = s(a);
                    if sep.is_empty() {
                        list(
                            text.encode_utf16()
                                .take(max)
                                .map(|c| self.string(String::from_utf16_lossy(&[c])))
                                .collect(),
                        )
                    } else {
                        list(text.split(&sep).take(max).map(|x| self.string(x)).collect())
                    }
                }
                "repeat" => {
                    let count = n(a) as usize;
                    if n(a) < 0. || text.len().saturating_mul(count) > 16_000_000 {
                        return Err("Invalid repeat length".into());
                    }
                    string(text.repeat(count))
                }
                "padStart" | "padEnd" => {
                    let total = n(a) as usize;
                    if total > 16_000_000 {
                        return Err("Invalid padding length".into());
                    }
                    let pad = if b.missing() { " ".to_string() } else { s(b) };
                    if pad.is_empty() {
                        return Ok(receiver);
                    }
                    let extra = String::from_utf16_lossy(
                        &pad.encode_utf16()
                            .cycle()
                            .take(total.saturating_sub(len))
                            .collect::<Vec<_>>(),
                    );
                    string(if key == "padStart" {
                        extra + &text
                    } else {
                        text + &extra
                    })
                }
                "replace" | "replaceAll" => {
                    let search = s(a);
                    let mut out = String::new();
                    let mut last = 0;
                    for (i, part) in text.match_indices(&search) {
                        out.push_str(&text[last..i]);
                        if self.is_function(b) {
                            out.push_str(&s(self.call(
                                b,
                                V::Undefined,
                                &[a, V::Num(text[..i].encode_utf16().count() as f64), receiver],
                            )?))
                        } else {
                            out.push_str(&s(b).replace("$&", part).replace("$$", "$"))
                        }
                        last = i + part.len();
                        if key == "replace" {
                            break;
                        }
                    }
                    out.push_str(&text[last..]);
                    string(out)
                }
                "localeCompare" => Ok(V::Num(match text.cmp(&s(a)) {
                    Ordering::Less => -1.,
                    Ordering::Greater => 1.,
                    Ordering::Equal => 0.,
                })),
                "concat" => string(text + &args.iter().copied().map(s).collect::<String>()),
                _ => Err(unknown().into()),
            };
        }
        if self.is_function(receiver) {
            match key {
                "call" => return self.call(receiver, a, args.get(1..).unwrap_or_default()),
                "apply" => {
                    return self.call(
                        receiver,
                        a,
                        &if b.nullish() { vec![] } else { self.values(b)? },
                    );
                }
                "bind" => {
                    let mut env = vec![receiver, a];
                    env.extend(args.iter().skip(1));
                    return Ok(self.function(
                        "bound",
                        |cx, env, _, rest| cx.call(env[0], env[1], &[&env[2..], rest].concat()),
                        &env,
                    ));
                }
                _ => (),
            }
        }
        if let V::Num(x) = receiver {
            match key {
                "toFixed" => {
                    let digits = n(a) as usize;
                    if digits > 100 || n(a) < 0. {
                        return Err("Invalid fraction digit count".into());
                    }
                    if !x.is_finite() || x.abs() >= 1e21 {
                        return string(s(receiver));
                    }
                    return string(format!("{x:.digits$}"));
                }
                "toPrecision" if !a.missing() => {
                    let digits = n(a) as usize;
                    if !(1..=100).contains(&digits) {
                        return Err("Invalid precision".into());
                    }
                    let decimals =
                        ((digits as isize) - 1 - (x.abs().log10().floor() as isize).max(-324))
                            .clamp(0, 424) as usize;
                    return string(format!("{x:.decimals$}"));
                }
                "toString" if !a.missing() && n(a) != 10. => {
                    let radix = n(a) as u64;
                    if !(2..=36).contains(&radix) || x.fract() != 0. {
                        return Err("Expected integer and radix 2..36".into());
                    }
                    let mut digits = Vec::new();
                    let mut i = x.abs() as u64;
                    loop {
                        digits.push(char::from_digit((i % radix) as u32, radix as u32).unwrap());
                        i /= radix;
                        if i == 0 {
                            break;
                        }
                    }
                    if x < 0. {
                        digits.push('-')
                    }
                    return string(digits.into_iter().rev().collect());
                }
                _ => (),
            }
        }
        match key {
            "valueOf" => Ok(receiver),
            "toString" | "toLocaleString" => string(s(receiver)),
            "hasOwnProperty" => Ok(V::Bool(self.has(receiver, &s(a)))),
            _ => Err(unknown().into()),
        }
    }
}
