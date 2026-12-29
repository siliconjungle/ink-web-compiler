use crate::color::ToColorColor;
use color::DynamicColor;
use kurbo::{self, Affine, Point, Rect, Vec2};
use peniko::{self, ColorStop, Gradient, LinearGradientPosition, SweepGradientPosition};
use style::color::AbsoluteColor;
use style::{
    OwnedSlice,
    values::{
        computed::{
            Angle, AngleOrPercentage, CSSPixelLength, Gradient as StyloGradient, LengthPercentage,
            LineDirection, Percentage,
        },
        generics::{
            NonNegative,
            color::GenericColor,
            image::{
                EndingShape, GenericCircle, GenericEllipse, GenericEndingShape, GenericGradient,
                GenericGradientItem, GradientFlags, ShapeExtent,
            },
            position::GenericPosition,
        },
        specified::{
            percentage::ToPercentage,
            position::{HorizontalPositionKeyword, VerticalPositionKeyword},
        },
    },
};

type GradientItem<T> = GenericGradientItem<GenericColor<Percentage>, T>;
type LinearGradient<'a> = (
    &'a LineDirection,
    &'a [GradientItem<LengthPercentage>],
    GradientFlags,
);
type RadialGradient<'a> = (
    &'a EndingShape<NonNegative<CSSPixelLength>, NonNegative<LengthPercentage>>,
    &'a GenericPosition<LengthPercentage, LengthPercentage>,
    &'a OwnedSlice<GenericGradientItem<GenericColor<Percentage>, LengthPercentage>>,
    GradientFlags,
);
type ConicGradient<'a> = (
    &'a Angle,
    &'a GenericPosition<LengthPercentage, LengthPercentage>,
    &'a OwnedSlice<GenericGradientItem<GenericColor<Percentage>, AngleOrPercentage>>,
    GradientFlags,
);

pub(crate) fn to_peniko_gradient(
    gradient: &StyloGradient,
    origin_rect: Rect,
    scale: f64,
    current_color: &AbsoluteColor,
) -> (peniko::Gradient, Option<Affine>) {
    // Resolve every direction, stop, radius and focal point in the
    // tile's CSS pixel coordinate system. Scale the brush exactly once.
    let origin_rect = Affine::scale(scale.recip()).transform_rect_bbox(origin_rect);
    let method = match gradient {
        GenericGradient::Linear {
            color_interpolation_method,
            ..
        }
        | GenericGradient::Radial {
            color_interpolation_method,
            ..
        }
        | GenericGradient::Conic {
            color_interpolation_method,
            ..
        } => color_interpolation_method,
    };
    use color::{ColorSpaceTag as Tag, HueDirection as Hue};
    use style::color::{ColorSpace as Space, mix::HueInterpolationMethod as Direction};
    let interpolation_cs = match method.space {
        Space::Srgb => Tag::Srgb,
        Space::SrgbLinear => Tag::LinearSrgb,
        Space::Hsl => Tag::Hsl,
        Space::Hwb => Tag::Hwb,
        Space::Lab => Tag::Lab,
        Space::Lch => Tag::Lch,
        Space::Oklab => Tag::Oklab,
        Space::Oklch => Tag::Oklch,
        Space::DisplayP3 => Tag::DisplayP3,
        Space::A98Rgb => Tag::A98Rgb,
        Space::ProphotoRgb => Tag::ProphotoRgb,
        Space::Rec2020 => Tag::Rec2020,
        Space::XyzD50 => Tag::XyzD50,
        // Linear Display-P3 and XYZ D65 differ by a linear basis change.
        Space::DisplayP3Linear | Space::XyzD65 => Tag::XyzD65,
    };
    let hue_direction = match method.hue {
        Direction::Shorter | Direction::Specified => Hue::Shorter,
        Direction::Longer => Hue::Longer,
        Direction::Increasing => Hue::Increasing,
        Direction::Decreasing => Hue::Decreasing,
    };
    let paint = Gradient {
        interpolation_cs,
        hue_direction,
        ..Gradient::default()
    };
    let (paint, transform) = match gradient {
        // https://developer.mozilla.org/en-US/docs/Web/CSS/gradient/linear-gradient
        GenericGradient::Linear {
            direction,
            items,
            flags,
            // compat_mode,
            ..
        } => linear_gradient(
            (direction, items, *flags),
            origin_rect,
            paint,
            current_color,
        ),
        GenericGradient::Radial {
            shape,
            position,
            items,
            flags,
            // compat_mode,
            ..
        } => radial_gradient(
            (shape, position, items, *flags),
            origin_rect,
            paint,
            current_color,
        ),
        GenericGradient::Conic {
            angle,
            position,
            items,
            flags,
            ..
        } => conic_gradient(
            (angle, position, items, *flags),
            origin_rect,
            paint,
            current_color,
        ),
    };
    let transform = if scale == 1.0 {
        transform
    } else {
        Some(transform.unwrap_or(Affine::IDENTITY).then_scale(scale))
    };
    (paint, transform)
}

fn linear_gradient(
    params: LinearGradient,
    rect: Rect,
    mut gradient: Gradient,
    current_color: &AbsoluteColor,
) -> (peniko::Gradient, Option<Affine>) {
    let (direction, items, flags) = params;

    let center = rect.center();
    let (start, end) = match direction {
        LineDirection::Angle(angle) => {
            let angle = -angle.radians64() + std::f64::consts::PI;
            let offset_length =
                rect.width() / 2.0 * angle.sin().abs() + rect.height() / 2.0 * angle.cos().abs();
            let offset_vec = Vec2::new(angle.sin(), angle.cos()) * offset_length;
            (center - offset_vec, center + offset_vec)
        }
        LineDirection::Horizontal(horizontal) => {
            let start = Point::new(rect.x0, rect.y0 + rect.height() / 2.0);
            let end = Point::new(rect.x1, rect.y0 + rect.height() / 2.0);
            match horizontal {
                HorizontalPositionKeyword::Right => (start, end),
                HorizontalPositionKeyword::Left => (end, start),
            }
        }
        LineDirection::Vertical(vertical) => {
            let start = Point::new(rect.x0 + rect.width() / 2.0, rect.y0);
            let end = Point::new(rect.x0 + rect.width() / 2.0, rect.y1);
            match vertical {
                VerticalPositionKeyword::Top => (end, start),
                VerticalPositionKeyword::Bottom => (start, end),
            }
        }
        LineDirection::Corner(horizontal, vertical) => {
            // CSS Images 3: the gradient line is perpendicular to the
            // diagonal joining the two corners beside the named corner.
            let (w, h) = (rect.width(), rect.height());
            let dx = match horizontal {
                HorizontalPositionKeyword::Right => h,
                HorizontalPositionKeyword::Left => -h,
            };
            let dy = match vertical {
                VerticalPositionKeyword::Bottom => w,
                VerticalPositionKeyword::Top => -w,
            };
            let axis = Vec2::new(dx, dy);
            let extent = axis * (w * h / axis.hypot2().max(f64::MIN_POSITIVE));
            (center - extent, center + extent)
        }
    };

    let gradient_length = CSSPixelLength::new(start.distance(end) as f32);
    let repeating = flags.contains(GradientFlags::REPEATING);

    gradient.kind = LinearGradientPosition::new(start, end).into();
    if repeating {
        gradient.extend = peniko::Extend::Repeat;
    }

    let (first_offset, last_offset) = resolve_length_color_stops(
        current_color,
        items,
        gradient_length,
        &mut gradient,
        repeating,
    );
    if first_offset != 0.0 || last_offset != 1.0 {
        gradient.kind = peniko::GradientKind::Linear(LinearGradientPosition {
            start: start + (end - start) * first_offset as f64,
            end: start + (end - start) * last_offset as f64,
        });
    }

    (gradient, None)
}

fn radial_gradient(
    params: RadialGradient,
    rect: Rect,
    mut gradient: Gradient,
    current_color: &AbsoluteColor,
) -> (peniko::Gradient, Option<Affine>) {
    let (shape, position, items, flags) = params;
    let repeating = flags.contains(GradientFlags::REPEATING);

    gradient.kind = peniko::RadialGradientPosition::new(Point::ORIGIN, 1.).into();
    if repeating {
        gradient.extend = peniko::Extend::Repeat;
    }

    let (width_px, height_px) = (
        resolve_gradient_length(&position.horizontal, rect.width()),
        resolve_gradient_length(&position.vertical, rect.height()),
    );

    let gradient_scale: Option<Vec2> = match shape {
        GenericEndingShape::Circle(circle) => {
            let scale = match circle {
                GenericCircle::Extent(extent) => match extent {
                    ShapeExtent::FarthestSide => width_px
                        .max(rect.width() - width_px)
                        .max(height_px.max(rect.height() - height_px)),
                    ShapeExtent::ClosestSide => width_px
                        .abs()
                        .min((rect.width() - width_px).abs())
                        .min(height_px.abs().min((rect.height() - height_px).abs())),
                    ShapeExtent::FarthestCorner => width_px
                        .abs()
                        .max((rect.width() - width_px).abs())
                        .hypot(height_px.abs().max((rect.height() - height_px).abs())),
                    ShapeExtent::ClosestCorner => width_px
                        .abs()
                        .min((rect.width() - width_px).abs())
                        .hypot(height_px.abs().min((rect.height() - height_px).abs())),
                    _ => 0.0,
                },
                GenericCircle::Radius(radius) => radius.0.px() as f64,
            };
            Some(Vec2::new(scale, scale))
        }
        GenericEndingShape::Ellipse(ellipse) => match ellipse {
            GenericEllipse::Extent(extent) => match extent {
                ShapeExtent::FarthestCorner | ShapeExtent::FarthestSide => {
                    let mut scale = Vec2::new(
                        width_px.max(rect.width() - width_px),
                        height_px.max(rect.height() - height_px),
                    );
                    if *extent == ShapeExtent::FarthestCorner {
                        scale *= 2.0_f64.sqrt();
                    }
                    Some(scale)
                }
                ShapeExtent::ClosestCorner | ShapeExtent::ClosestSide => {
                    let mut scale = Vec2::new(
                        width_px.abs().min((rect.width() - width_px).abs()),
                        height_px.abs().min((rect.height() - height_px).abs()),
                    );
                    if *extent == ShapeExtent::ClosestCorner {
                        scale *= 2.0_f64.sqrt();
                    }
                    Some(scale)
                }
                _ => None,
            },
            GenericEllipse::Radii(x, y) => Some(Vec2::new(
                resolve_gradient_length(&x.0, rect.width()),
                resolve_gradient_length(&y.0, rect.height()),
            )),
        },
    };

    let gradient_transform = {
        // If the gradient has no valid scale, we don't need to calculate the color stops
        if let Some(mut gradient_scale) = gradient_scale {
            // CSS Images 3 §3.2.3 prescribes a tiny circle, or a long,
            // narrow ellipse, to keep a zero radius invertible.
            let tiny = f32::EPSILON as f64;
            if gradient_scale.x == 0. {
                let y = match shape {
                    GenericEndingShape::Circle(_) => tiny,
                    GenericEndingShape::Ellipse(_) => tiny.recip(),
                };
                gradient_scale = Vec2::new(tiny, y);
            } else if gradient_scale.y == 0. {
                gradient_scale = Vec2::new(tiny.recip(), tiny);
            }
            let (first_offset, last_offset) = resolve_length_color_stops(
                current_color,
                items,
                CSSPixelLength::new(gradient_scale.x as f32),
                &mut gradient,
                repeating,
            );
            if gradient.stops.len() >= 2 {
                // The period alone loses the phase when the first stop is nonzero.
                let (start, end) = if repeating {
                    let period = last_offset - first_offset;
                    let phase = first_offset.rem_euclid(period);
                    (phase, phase + period)
                } else {
                    (first_offset, last_offset)
                };
                gradient.kind = peniko::RadialGradientPosition::new_two_point(
                    Point::ORIGIN,
                    start,
                    Point::ORIGIN,
                    end,
                )
                .into();
            }
            Some(
                Affine::scale_non_uniform(gradient_scale.x, gradient_scale.y)
                    .then_translate(get_translation(position, rect)),
            )
        } else {
            None
        }
    };

    (gradient, gradient_transform)
}

fn conic_gradient(
    params: ConicGradient,
    rect: Rect,
    mut gradient: Gradient,
    current_color: &AbsoluteColor,
) -> (peniko::Gradient, Option<Affine>) {
    let (angle, position, items, flags) = params;

    let repeating = flags.contains(GradientFlags::REPEATING);
    gradient.kind = SweepGradientPosition::new(Point::ORIGIN, 0., std::f32::consts::TAU).into();
    if repeating {
        gradient.extend = peniko::Extend::Repeat;
    }

    let (first_offset, last_offset) = resolve_angle_color_stops(
        current_color,
        items,
        CSSPixelLength::new(1.0),
        &mut gradient,
        repeating,
    );
    if gradient.stops.len() >= 2 {
        gradient.kind = peniko::GradientKind::Sweep(SweepGradientPosition {
            center: Point::new(0.0, 0.0),
            start_angle: std::f32::consts::PI * 2.0 * first_offset,
            end_angle: std::f32::consts::PI * 2.0 * last_offset,
        });
    }

    let gradient_transform = Some(
        Affine::rotate(angle.radians() as f64 - std::f64::consts::PI / 2.0)
            .then_translate(get_translation(position, rect)),
    );

    (gradient, gradient_transform)
}

#[inline]
fn resolve_length_color_stops(
    current_color: &AbsoluteColor,
    items: &[GradientItem<LengthPercentage>],
    gradient_length: CSSPixelLength,
    gradient: &mut Gradient,
    repeating: bool,
) -> (f32, f32) {
    resolve_color_stops(
        current_color,
        items,
        gradient_length,
        gradient,
        repeating,
        |gradient_length: CSSPixelLength, position: &LengthPercentage| -> Option<f32> {
            position
                .to_percentage_of(gradient_length)
                .map(|percentage| percentage.to_percentage().unwrap_or(0.0))
        },
    )
}

#[inline]
fn resolve_color_stops<T>(
    current_color: &AbsoluteColor,
    items: &[GradientItem<T>],
    gradient_length: CSSPixelLength,
    gradient: &mut Gradient,
    repeating: bool,
    item_resolver: impl Fn(CSSPixelLength, &T) -> Option<f32>,
) -> (f32, f32) {
    // CSS Images 3 colour-stop fixup. Place automatic runs between
    // their neighbouring positions, after clamping backwards positions.
    if items.is_empty() {
        return (0., 1.);
    }
    let mut offsets: smallvec::SmallVec<[Option<f32>; 8]> = items
        .iter()
        .map(|item| match item {
            GenericGradientItem::SimpleColorStop(_) => None,
            GenericGradientItem::ComplexColorStop { position, .. }
            | GenericGradientItem::InterpolationHint(position) => {
                item_resolver(gradient_length, position)
            }
        })
        .collect();
    let last = offsets.len() - 1;
    offsets[0].get_or_insert(0.);
    offsets[last].get_or_insert(1.);
    let mut previous = 0;
    for i in 1..offsets.len() {
        if let Some(value) = offsets[i] {
            let start = offsets[previous].unwrap();
            let end = value.max(start);
            let step = (end as f64 - start as f64) / (i - previous) as f64;
            for (j, position) in offsets[previous + 1..i].iter_mut().enumerate() {
                *position = Some((start as f64 + step * (j + 1) as f64) as f32);
            }
            offsets[i] = Some(end);
            previous = i;
        }
    }
    let zero_period = repeating && offsets[0] == offsets[last];
    let mut hint: Option<f32> = None;
    for (idx, item) in items.iter().enumerate() {
        let offset = offsets[idx].unwrap();
        let color = match item {
            GenericGradientItem::SimpleColorStop(color)
            | GenericGradientItem::ComplexColorStop { color, .. } => {
                color.resolve_to_absolute(current_color).as_dynamic_color()
            }
            GenericGradientItem::InterpolationHint(_) => {
                if !zero_period {
                    hint = Some(offset);
                }
                continue;
            }
        };

        match hint.take() {
            None => gradient.stops.push(peniko::ColorStop { color, offset }),
            Some(hint) => {
                let &last_stop = gradient.stops.last().unwrap();

                if hint <= last_stop.offset {
                    gradient.stops.push(ColorStop {
                        color,
                        offset: last_stop.offset,
                    });
                    gradient.stops.push(ColorStop { color, offset });
                } else if hint >= offset {
                    gradient.stops.push(ColorStop {
                        color: last_stop.color,
                        offset,
                    });
                    gradient.stops.push(ColorStop { color, offset });
                } else if hint == (last_stop.offset + offset) / 2.0 {
                    gradient.stops.push(peniko::ColorStop { color, offset });
                } else {
                    let mid_point = (hint - last_stop.offset) / (offset - last_stop.offset);
                    let mut interpolate_stop = |cur_offset: f32| {
                        let relative_offset =
                            (cur_offset - last_stop.offset) / (offset - last_stop.offset);
                        let multiplier = relative_offset.powf(0.5f32.log(mid_point));
                        let color = last_stop
                            .color
                            .interpolate(color, gradient.interpolation_cs, gradient.hue_direction)
                            .eval(multiplier);
                        gradient.stops.push(peniko::ColorStop {
                            color,
                            offset: cur_offset,
                        });
                    };
                    if mid_point > 0.5 {
                        for i in 0..7 {
                            interpolate_stop(
                                last_stop.offset
                                    + (hint - last_stop.offset) * (7.0 + i as f32) / 13.0,
                            );
                        }
                        interpolate_stop(hint + (offset - hint) / 3.0);
                        interpolate_stop(hint + (offset - hint) * 2.0 / 3.0);
                    } else {
                        interpolate_stop(last_stop.offset + (hint - last_stop.offset) / 3.0);
                        interpolate_stop(last_stop.offset + (hint - last_stop.offset) * 2.0 / 3.0);
                        for i in 0..7 {
                            interpolate_stop(hint + (offset - hint) * (i as f32) / 13.0);
                        }
                    }
                    gradient.stops.push(peniko::ColorStop { color, offset });
                }
            }
        }
    }

    normalize_stops(gradient, repeating)
}

// CSS Images 3 §3.3 gives equal intervals to colour stops of a zero-length
// period. Average in premultiplied sRGBA, counting each interior stop twice.
fn average_color(stops: &[ColorStop]) -> DynamicColor {
    let mut channels = [0.; 4];
    let intervals = stops.len() - 1;
    if intervals == 0 {
        return stops[0].color;
    }
    for (i, stop) in stops.iter().enumerate() {
        let weight = if i == 0 || i == intervals { 0.5 } else { 1. };
        let color = stop.color.to_alpha_color::<color::Srgb>().premultiply();
        for (dst, value) in channels.iter_mut().zip(color.components) {
            *dst += value * weight / intervals as f32;
        }
    }
    let color = color::PremulColor::<color::Srgb>::new(channels).un_premultiply();
    DynamicColor::from_alpha_color(color)
}

// Normalize the authored interval. Padding with copies of the end colours
// would traverse the full circle in "longer hue".
fn normalize_stops(gradient: &mut Gradient, repeating: bool) -> (f32, f32) {
    if !repeating && matches!(gradient.kind, peniko::GradientKind::Radial(_)) {
        // Peniko cannot represent negative radii. Evaluate the colour at
        // radius zero before discarding stops inside the centre.
        let count = gradient.stops.partition_point(|s| s.offset < 0.);
        if count > 0 {
            let left = gradient.stops[count - 1];
            gradient.stops.drain(..count);
            if let Some(right) = gradient.stops.first() {
                if right.offset > 0. {
                    let t = -left.offset / (right.offset - left.offset);
                    let color = left
                        .color
                        .interpolate(
                            right.color,
                            gradient.interpolation_cs,
                            gradient.hue_direction,
                        )
                        .eval(t);
                    gradient.stops.insert(0, ColorStop { color, offset: 0. });
                }
            } else {
                gradient.stops.push(ColorStop {
                    color: left.color,
                    offset: 0.,
                });
            }
        }
    }
    let mut first = gradient.stops.first().unwrap().offset;
    let mut last = gradient.stops.last().unwrap().offset;
    if first == last {
        gradient.hue_direction = color::HueDirection::Shorter;
        if !repeating && first > 0. {
            // Adjacent non-repeating stops describe a hard colour edge.
            for stop in &mut *gradient.stops {
                stop.offset = 0.5;
            }
            return (0., first * 2.);
        }
        let color = if repeating {
            average_color(&gradient.stops)
        } else {
            gradient.stops.last().unwrap().color
        };
        gradient.stops.clear();
        for offset in [0., 1.] {
            gradient.stops.push(ColorStop { color, offset });
        }
        return (0., 1.);
    }
    if !repeating {
        // A jump at the first or last stop needs a non-empty interval
        // for the adjacent solid colour. Pad only those ends.
        if gradient.stops[1].offset == first {
            first = first.min(0.);
        }
        if gradient.stops[gradient.stops.len() - 2].offset == last {
            last = last.max(1.);
        }
    }
    if first != 0. || last != 1. {
        let period = last as f64 - first as f64;
        for stop in &mut *gradient.stops {
            stop.offset = ((stop.offset as f64 - first as f64) / period) as f32;
        }
    }
    (first, last)
}

#[inline]
fn resolve_angle_color_stops(
    current_color: &AbsoluteColor,
    items: &[GradientItem<AngleOrPercentage>],
    gradient_length: CSSPixelLength,
    gradient: &mut Gradient,
    repeating: bool,
) -> (f32, f32) {
    resolve_color_stops(
        current_color,
        items,
        gradient_length,
        gradient,
        repeating,
        |_gradient_length: CSSPixelLength, position: &AngleOrPercentage| -> Option<f32> {
            match position {
                AngleOrPercentage::Angle(angle) => {
                    Some(angle.radians() / (std::f64::consts::PI * 2.0) as f32)
                }
                AngleOrPercentage::Percentage(percentage) => {
                    Some(percentage.to_percentage().unwrap_or(0.0))
                }
            }
        },
    )
}

#[inline]
fn resolve_gradient_length(value: &LengthPercentage, basis: f64) -> f64 {
    // Percentage resolution can overflow even though computed lengths are finite.
    value
        .resolve(CSSPixelLength::new(basis as f32))
        .px()
        .clamp(f32::MIN, f32::MAX) as f64
}

#[inline]
fn get_translation(
    position: &GenericPosition<LengthPercentage, LengthPercentage>,
    rect: Rect,
) -> Vec2 {
    Vec2::new(
        rect.x0 + resolve_gradient_length(&position.horizontal, rect.width()),
        rect.y0 + resolve_gradient_length(&position.vertical, rect.height()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gradient_percentage_overflow_is_clamped() {
        for percentage in [f32::MAX, f32::MIN] {
            let value = LengthPercentage::new_percent(Percentage(percentage));
            assert_eq!(resolve_gradient_length(&value, 300.0), percentage as f64);
        }
    }

    #[test]
    fn finite_gradient_lengths_are_preserved() {
        let length = LengthPercentage::new_length(CSSPixelLength::new(-12.0));
        let percentage = LengthPercentage::new_percent(Percentage(-0.5));
        assert_eq!(resolve_gradient_length(&length, 300.0), -12.0);
        assert_eq!(resolve_gradient_length(&percentage, 300.0), -150.0);
    }
}
