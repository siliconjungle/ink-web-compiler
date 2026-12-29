//! Numeric inputs to compiler-generated declaration constructors.
//! A rejected value drops its containing declaration, including any
//! shorthand resets, without disturbing the other properties of a node.

pub fn number(value: f64, factor: f64, min: f64, max: f64) -> Option<f32> {
    if !(min..=max).contains(&value) {
        return None;
    }
    let result = (value * factor) as f32;
    result.is_finite().then_some(result)
}

pub fn integer(value: f64, min: i32, max: i32) -> Option<i32> {
    if !(f64::from(min)..=f64::from(max)).contains(&value) || value.fract() != 0.0 {
        return None;
    }
    Some(value as i32)
}

pub fn channel(value: f32) -> u8 {
    value.clamp(0.0, 255.0).round() as u8
}
