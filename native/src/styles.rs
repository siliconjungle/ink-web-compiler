//! Typed CSS produced by the Ink web compiler.
//!
//! Each generated declaration is a real Stylo specified value. Keep rule
//! templates independent of a document's style lock so a view can be mounted
//! more than once. Only the document-owned copies use Servo's shared lock.

#[path = "styles/container.rs"]
pub mod container;
#[path = "styles/dynamic.rs"]
pub mod dynamic;

use blitz_dom::{BaseDocument, NodeId, QualName};
use blitz_traits::shell::{ColorScheme, Viewport};
use cssparser::SourceLocation;
use style::device::Device;
use style::invalidation::element::restyle_hints::RestyleHint;
use style::properties::{PropertyDeclarationBlock, declaration_block::Importance};
use style::selector_parser::SelectorImpl;
use style::servo_arc::Arc;
use style::shared_lock::SharedRwLock;
use style::stylesheets::{
    CssRule, CssRules, KeyframesRule, LayerBlockRule, LayerStatementRule, Origin, ScopeRule,
    StyleRule,
    keyframes_rule::{Keyframe, KeyframePercentage, KeyframeSelectors},
    layer_rule::LayerName,
    scope_rule::ScopeBounds,
};
use style::values::KeyframesName;

// Generated programs depend only on ink_web_render. Do not require them to
// import Stylo or the matching selectors crate independently.

pub use cssparser::UnicodeRange;
pub use selectors::attr::{AttrSelectorOperator as AttrOp, ParsedCaseSensitivity as Case};
pub use selectors::parser::{AnPlusB, Combinator, LocalName, NthSelectorData as Nth, NthType};
pub use style::color::{
    ColorSpace as Space,
    mix::{ColorInterpolationMethod as Interpolation, HueInterpolationMethod as Hue},
};
pub use style::counter_style::CounterStyle;
pub use style::font_face as font;
pub use style::media_queries::MediaType;
pub use style::properties::ShorthandId as Short;
pub use style::properties::{
    CSSWideKeyword as Wide, LonghandId as Id, PropertyDeclaration as P, longhands as lh,
};
pub use style::queries::values::PrefersContrast as Contrast;
use style::queries::values::{PrefersReducedMotion, PrefersReducedTransparency};
pub use style::selector_parser::{NonTSPseudoClass as Pseudo, PseudoElement as Element};
pub use style::servo::media_features::PointerCapabilities as Pointer;
pub use style::values::CustomIdent;
pub use style::values::computed::font::{GenericFontFamily as Family, SingleFontFamily as Face};
pub use style::values::computed::ui::CursorKind;
pub use style::values::generics::NonNegative as Positive;
pub use style::values::generics::easing::{StepPosition, TimingKeyword};
pub use style::values::generics::grid::{RepeatCount, TrackListValue, TrackRepeat};
pub use style::values::generics::image::{Circle, Ellipse, EndingShape, ShapeExtent};
pub use style::values::specified::LengthPercentage as Distance;
pub use style::values::specified::align::AlignFlags as Align;
pub use style::values::specified::background::BackgroundRepeatKeyword as Repeat;
pub use style::values::specified::calc::{CalcNode as Math, Leaf};
pub use style::values::specified::font::AbsoluteFontWeight as Weight;
pub use style::values::specified::image::LineDirection as Direction;
pub use style::values::specified::length::LengthUnit as Unit;
pub use style::values::specified::length::NonNegativeLengthPercentageOrNormal as Gap;
pub use style::values::specified::position::{HorizontalPosition as X, VerticalPosition as Y};
pub use style::values::specified::position::{
    HorizontalPositionKeyword as Horizontal, VerticalPositionKeyword as Vertical,
};
pub use style::values::specified::text::Spacing;
pub use style::values::specified::transform::{
    OriginComponent as OriginAxis, TransformOperation as TransformOp,
};
pub use style::values::{generics as g, specified as v};

pub type Part = selectors::parser::Component<SelectorImpl>;
pub type AttrTest = selectors::attr::ParsedAttrSelectorOperation<
    <SelectorImpl as selectors::SelectorImpl>::AttrValue,
>;
pub type Selector = selectors::parser::Selector<SelectorImpl>;
pub type Selectors = selectors::parser::SelectorList<SelectorImpl>;
pub type Declarations = Vec<(P, bool)>;
pub type Stop = g::image::GradientItem<v::Color, Distance>;
pub type AngularStop = g::image::GradientItem<v::Color, v::AngleOrPercentage>;
pub type Frame = (Vec<f32>, Declarations, u32, u32);

pub struct Sheet(pub Vec<Rule>);

pub enum Rule {
    Style(Selectors, Declarations, u32, u32),
    Layer(Option<LayerName>, Vec<Rule>, u32, u32),
    Scope(Option<Selectors>, Option<Selectors>, Vec<Rule>, u32, u32),
    Order(Vec<LayerName>, u32, u32),
    Media(fn(&Media) -> bool, Vec<Rule>),
    Container(container::Query, Vec<Rule>),
    ContainerUnits,
    Font(Box<font::Descriptors>, u32, u32),
    Keyframes(&'static str, Vec<Frame>, u32, u32),
}

/// The CSS viewport in logical pixels and media-query inputs. Reattach
/// conditional sheets on changes. Property lengths stay live in Stylo.
#[derive(Clone)]
pub struct Media {
    pub width: f32,
    pub height: f32,
    pub dark: bool,
    pub scale: f32,
    pub media_type: MediaType,
    pub contrast: Contrast,
    pub reduced_motion: bool,
    pub reduced_transparency: bool,
    pub forced_colors: bool,
    pub pointer: Pointer,
    pub any_pointer: Pointer,
}

impl Media {
    /// Flush pending viewport and media-type changes before taking a snapshot.
    pub fn from_document(doc: &mut BaseDocument) -> Self {
        let device = doc.stylist_device();
        Self {
            media_type: device.media_type(),
            contrast: device.contrast(),
            reduced_motion: device.reduced_motion() == PrefersReducedMotion::Reduce,
            reduced_transparency: device.reduced_transparency()
                == PrefersReducedTransparency::Reduce,
            forced_colors: device.forced_colors() == v::color::ForcedColors::Active,
            pointer: device.primary_pointer_capabilities(),
            any_pointer: device.all_pointer_capabilities(),
            ..Self::from(doc.viewport())
        }
    }
}

impl From<&Viewport> for Media {
    fn from(viewport: &Viewport) -> Self {
        let (width, height) = viewport.logical_size();
        Self {
            width,
            height,
            dark: viewport.color_scheme == ColorScheme::Dark,
            scale: viewport.scale(),
            media_type: MediaType::screen(),
            contrast: Contrast::NoPreference,
            reduced_motion: false,
            reduced_transparency: false,
            forced_colors: false,
            pointer: Pointer::default(),
            any_pointer: Pointer::default(),
        }
    }
}

pub fn layer(parts: &[&str]) -> LayerName {
    LayerName(parts.iter().map(|s| (*s).into()).collect())
}

pub fn selectors(parts: Vec<Selector>) -> Selectors {
    Selectors::from_iter(parts.into_iter())
}

/// Mirror ParseRelative::ForScope, including :scope or & inside a functional
/// selector. The implicit descendant carries no extra specificity.
pub fn scoped_selector(mut parts: Vec<Part>) -> Selector {
    if matches!(parts.first(), Some(Part::Combinator(_))) {
        parts.insert(0, Part::ImplicitScope);
    } else {
        let selector = Selector::from_components(parts.clone());
        if selector.has_scope_selector() || selector.has_parent_selector() {
            return selector;
        }
        parts.splice(
            0..0,
            [
                Part::ImplicitScope,
                Part::Combinator(Combinator::Descendant),
            ],
        );
    }
    Selector::from_components(parts)
}

/// Used only for a forgiving list with no valid branches. Preserve the
/// zero specificity of Invalid without retaining any authored text.
pub fn never_matches() -> Selector {
    Selector::from_components(vec![Part::Invalid(Arc::new(String::new()))])
}

// Blitz currently leaves NonTSPseudoClass::FocusVisible unmatched. Keep the
// real pseudo-class and give it a same-specificity fallback using :focus and
// a private, namespaced flag. No author HTML attribute can set this flag.
const FOCUS_NS: &str = "urn:ink-web:input-modality";
const FOCUS_NAME: &str = "ink-focus-visible";

fn focus_name() -> QualName {
    QualName::new(None, FOCUS_NS.into(), FOCUS_NAME.into())
}

/// Retain both forms of a mixed-case attribute name for the host's
/// document-mode lookup. Even an author wildcard cannot reach the private
/// input-modality marker. A real HTML attribute of that name stays visible.
pub fn attribute(name: &str, lower: &str, any_namespace: bool, operation: AttrTest) -> Part {
    use selectors::attr::{AttrSelectorWithOptionalNamespace, NamespaceConstraint};
    Part::AttributeOther(Box::new(AttrSelectorWithOptionalNamespace {
        namespace: (any_namespace && !matches!(lower, FOCUS_NAME | container::NAME))
            .then_some(NamespaceConstraint::Any),
        local_name: name.into(),
        local_name_lower: lower.into(),
        operation,
    }))
}

pub fn focus_visible() -> Part {
    use selectors::attr::{
        AttrSelectorWithOptionalNamespace, NamespaceConstraint, ParsedAttrSelectorOperation,
    };
    let flag = Part::AttributeOther(Box::new(AttrSelectorWithOptionalNamespace {
        namespace: Some(NamespaceConstraint::Specific((
            "ink".into(),
            FOCUS_NS.into(),
        ))),
        local_name: FOCUS_NAME.into(),
        local_name_lower: FOCUS_NAME.into(),
        operation: ParsedAttrSelectorOperation::Exists,
    }));
    Part::Is(selectors(vec![
        Selector::from_components(vec![Part::NonTSPseudoClass(Pseudo::FocusVisible)]),
        Selector::from_components(vec![
            Part::NonTSPseudoClass(Pseudo::Focus),
            Part::Where(selectors(vec![Selector::from_components(vec![flag])])),
        ]),
    ]))
}

/// A document's last input modality. Keyboard and initial programmatic
/// focus show a ring. A pointer press suppresses it except on text entries.
#[derive(Default)]
pub struct FocusRing {
    pointer: bool,
    marked: Option<NodeId>,
}

impl FocusRing {
    pub fn keyboard(&mut self) {
        self.pointer = false;
    }

    pub fn pointer(&mut self) {
        self.pointer = true;
    }

    /// Synchronize after focus changes or reconciliation, before resolving
    /// style. Return true only when the DOM actually needs to be restyled.
    pub fn sync(&mut self, doc: &mut BaseDocument) -> bool {
        let target = doc.get_focussed_node_id().filter(|id| {
            // Blitz returns the root as an event target when no element has focus.
            let Some(element) = doc
                .get_node(*id)
                .filter(|n| n.is_focussed())
                .and_then(|n| n.element_data())
            else {
                return false;
            };
            if !self.pointer {
                return true;
            }
            if element
                .attr(blitz_dom::LocalName::from("contenteditable"))
                .is_some_and(|s| {
                    s.is_empty()
                        || s.eq_ignore_ascii_case("true")
                        || s.eq_ignore_ascii_case("plaintext-only")
                })
            {
                return true;
            }
            match element.name.local.as_ref() {
                "textarea" => true,
                "input" => !matches!(
                    element
                        .attr(blitz_dom::LocalName::from("type"))
                        .unwrap_or("text")
                        .to_ascii_lowercase()
                        .as_str(),
                    "hidden"
                        | "button"
                        | "checkbox"
                        | "radio"
                        | "file"
                        | "submit"
                        | "image"
                        | "reset"
                        | "range"
                        | "color"
                ),
                _ => false,
            }
        });
        let has_flag = |doc: &BaseDocument, id: NodeId| {
            doc.get_node(id)
                .and_then(|n| n.attrs())
                .is_some_and(|attrs| attrs.iter().any(|attr| attr.name == focus_name()))
        };
        let mut changed = false;
        if let Some(old) = self.marked
            && Some(old) != target
            && has_flag(doc, old)
        {
            doc.mutate().clear_attribute(old, focus_name());
            changed = true;
        }
        if let Some(id) = target
            && !has_flag(doc, id)
        {
            doc.mutate().set_attribute(id, focus_name(), "");
            changed = true;
        }
        self.marked = target;
        changed
    }
}

/// Candidates arrive in ascending resolution order, with unsupported image
/// formats and subsequent equal densities removed during compilation.
pub fn image_set(items: Vec<(v::Image, f32, Option<&str>)>) -> v::Image {
    v::Image::ImageSet(Box::new(v::image::ImageSet {
        selected_index: usize::MAX,
        items: items
            .into_iter()
            .map(|(image, density, mime)| v::image::ImageSetItem {
                image,
                resolution: v::Resolution::from_dppx(density),
                mime_type: mime.unwrap_or_default().to_owned().into(),
                has_mime_type: mime.is_some(),
            })
            .collect(),
    }))
}

pub(crate) fn has_image_set(declarations: &Declarations) -> bool {
    let has_set = |image: &v::Image| matches!(image, v::Image::ImageSet(_));
    declarations.iter().any(|(property, _)| match property {
        P::BackgroundImage(images) => images.0.iter().any(has_set),
        P::MaskImage(images) => images.0.iter().any(has_set),
        P::ListStyleImage(image) => has_set(image),
        _ => false,
    })
}

// The Blitz painter handles URLs and gradients but skips ImageSet. Resolve
// the matching candidate on the document-owned copy, before image loading.
// Keep its specified colors, units and other element-dependent values live.
fn select_image(image: &mut v::Image, device: &Device, scale: f32) {
    use style::values::computed::{Context, ToComputedValue};
    let v::Image::ImageSet(set) = image else {
        return;
    };
    *image = Context::for_media_query_evaluation(
        device,
        selectors::matching::QuirksMode::NoQuirks,
        |cx| {
            set.items
                .iter()
                .find(|item| item.resolution.to_computed_value(cx).dppx() >= scale)
                .or_else(|| set.items.last())
                .map_or(v::Image::None, |item| item.image.clone())
        },
    );
}

fn block(declarations: &Declarations, device: &Device, scale: f32) -> PropertyDeclarationBlock {
    let mut block = PropertyDeclarationBlock::new();
    for (property, important) in declarations {
        let mut property = property.clone();
        match &mut property {
            P::BackgroundImage(images) => images
                .0
                .iter_mut()
                .for_each(|image| select_image(image, device, scale)),
            P::MaskImage(images) => images
                .0
                .iter_mut()
                .for_each(|image| select_image(image, device, scale)),
            P::ListStyleImage(image) => select_image(image, device, scale),
            _ => {}
        }
        block.push(
            property,
            if *important {
                Importance::Important
            } else {
                Importance::Normal
            },
        );
    }
    block
}

fn location(line: u32, column: u32) -> SourceLocation {
    SourceLocation {
        line: line - 1,
        column,
    }
}

fn rules(templates: &[Rule], lock: &SharedRwLock, media: &Media, device: &Device) -> Vec<CssRule> {
    let mut result = Vec::new();
    for template in templates {
        result.push(match template {
            Rule::Style(selectors, declarations, line, col) => {
                CssRule::Style(Arc::new(lock.wrap(StyleRule {
                    selectors: selectors.clone(),
                    block: Arc::new(lock.wrap(block(declarations, device, media.scale))),
                    rules: None,
                    source_location: location(*line, *col),
                })))
            }
            Rule::Order(names, line, col) => {
                CssRule::LayerStatement(Arc::new(LayerStatementRule {
                    names: names.clone(),
                    source_location: location(*line, *col),
                }))
            }
            Rule::Layer(name, children, line, col) => {
                CssRule::LayerBlock(Arc::new(LayerBlockRule {
                    name: name.clone(),
                    rules: CssRules::new(rules(children, lock, media, device), lock),
                    source_location: location(*line, *col),
                }))
            }
            Rule::Scope(start, end, children, line, col) => CssRule::Scope(Arc::new(ScopeRule {
                bounds: ScopeBounds {
                    start: start.clone(),
                    end: end.clone(),
                },
                rules: CssRules::new(rules(children, lock, media, device), lock),
                source_location: location(*line, *col),
            })),
            Rule::Container(_, children) => {
                // Guards live on the subject selectors. Their positions in
                // the cascade, including layer order, must stay unchanged.
                result.extend(rules(children, lock, media, device));
                continue;
            }
            Rule::ContainerUnits => continue,
            Rule::Media(matches, children) => {
                if matches(media) {
                    result.extend(rules(children, lock, media, device));
                }
                continue;
            }
            Rule::Font(descriptors, line, col) => {
                CssRule::FontFace(Arc::new(lock.wrap(font::FontFaceRule {
                    descriptors: (**descriptors).clone(),
                    source_location: location(*line, *col),
                })))
            }
            Rule::Keyframes(name, frames, line, col) => {
                let keyframes = frames
                    .iter()
                    .map(|(positions, decls, row, column)| {
                        let percentages = positions
                            .iter()
                            .copied()
                            .map(KeyframePercentage::new)
                            .collect();
                        Arc::new(lock.wrap(Keyframe {
                            selector: KeyframeSelectors::new_for_unit_testing(percentages),
                            block: Arc::new(lock.wrap(block(decls, device, media.scale))),
                            source_location: location(*row, *column),
                        }))
                    })
                    .collect();
                CssRule::Keyframes(Arc::new(lock.wrap(KeyframesRule {
                    name: KeyframesName::from_ident(name),
                    keyframes,
                    vendor_prefix: None,
                    source_location: location(*line, *col),
                })))
            }
        });
    }
    result
}

/// Attach an author sheet using the document's origin, URL and shared lock.
pub fn attach(doc: &mut BaseDocument, owner: NodeId, sheet: &Sheet) -> crate::Result<()> {
    let media = Media::from_document(doc);
    attach_with_media(doc, owner, sheet, &media)
}

/// Optionally supply shell preferences which the default Blitz device does not
/// expose. These affect authored media queries, not the platform paint policy.
pub fn attach_with_media(
    doc: &mut BaseDocument,
    owner: NodeId,
    sheet: &Sheet,
    media: &Media,
) -> crate::Result<()> {
    doc.get_node(owner)
        .and_then(|node| node.element_data())
        .ok_or("style owner must be an element")?;
    // StylesheetContents deliberately has no public constructor for a writable
    // sheet. Initialize the empty owner only. All application rules are typed.
    let stylesheet = doc.make_stylesheet("", Origin::Author);
    let lock = doc.guard();
    let target = stylesheet.0.contents.read_with(&lock.read()).rules.clone();
    let compiled = rules(&sheet.0, lock, media, doc.stylist().device());
    target.write_with(&mut lock.write()).0 = compiled;
    doc.add_stylesheet_for_node(stylesheet, owner);
    Ok(())
}

/// Set a complete style attribute directly, preserving inline specificity and
/// importance for the cascade and for later CSSOM property updates.
pub fn inline(
    doc: &mut BaseDocument,
    id: NodeId,
    declarations: &Declarations,
) -> crate::Result<()> {
    let style = Arc::new(doc.guard().wrap(block(
        declarations,
        doc.stylist().device(),
        doc.viewport().scale(),
    )));
    let node = doc.get_node_mut(id).ok_or("unknown inline style target")?;
    node.element_data_mut()
        .ok_or("inline style target must be an element")?
        .style_attribute = Some(style);
    node.set_restyle_hint(RestyleHint::RESTYLE_STYLE_ATTRIBUTE);
    Ok(())
}

pub fn nth_of(data: Nth, list: Selectors) -> Part {
    Part::NthOf(selectors::parser::NthOfSelectorData::new(
        &data,
        list.slice().iter().cloned(),
    ))
}

pub fn opacity(value: f32) -> v::Opacity {
    use style::values::computed::ToComputedValue;
    v::Opacity::from_computed_value(&value)
}

pub fn scale_factor(value: f32) -> v::transform::ScaleFactor {
    use style::values::computed::ToComputedValue;
    v::transform::ScaleFactor::from_computed_value(&value)
}

pub fn rgba(r: u8, g: u8, b: u8, alpha: f32) -> v::Color {
    v::Color::from_absolute_color(style::color::AbsoluteColor::srgb_legacy(r, g, b, alpha))
}

/// Construct SVG geometry from compiled commands. No SVG parser is involved.
pub fn svg_path(commands: Vec<v::svg_path::PathCommand>) -> v::svg_path::SVGPathData {
    v::svg_path::SVGPathData(style::ArcSlice::from_iter(commands.into_iter()))
}

/// Keep missing channels distinct from zero during interpolation, and
/// preserve wide gamut values until Stylo converts to the destination space.
pub fn absolute_color(space: Space, mut components: [Option<f32>; 4], legacy: bool) -> v::Color {
    use style::color::{AbsoluteColor, ColorFlags, convert::normalize_hue};
    match space {
        Space::Hsl | Space::Hwb => {
            components[0] = components[0].map(normalize_hue);
            if space == Space::Hsl {
                for value in components[1..3].iter_mut().flatten() {
                    *value = value.clamp(0., 100.);
                }
            }
        }
        Space::Lch | Space::Oklch => components[2] = components[2].map(normalize_hue),
        Space::Srgb if legacy => {
            for value in components[..3].iter_mut().flatten() {
                *value = dynamic::channel(*value) as f32 / 255.;
            }
        }
        _ => (),
    }
    let [first, second, third, alpha] = components;
    let mut color = AbsoluteColor::new(space, first, second, third, alpha);
    color.flags.set(ColorFlags::IS_LEGACY_SRGB, legacy);
    v::Color::from_absolute_color(color)
}

/// Preserve CurrentColor, missing channels and alpha normalization through
/// the cascade. Stylo performs the interpolation on the computed colors.
pub fn color_mix(interpolation: Interpolation, values: Vec<(v::Color, Option<f32>)>) -> v::Color {
    use g::color::{ColorMixKind, GenericColorMix, GenericColorMixItem};
    let total: f32 = values.iter().filter_map(|item| item.1).sum();
    let missing = values.iter().filter(|item| item.1.is_none()).count();
    let remainder = (1.0 - total).max(0.0) / missing.max(1) as f32;
    let items = values
        .into_iter()
        .map(|(color, weight)| GenericColorMixItem {
            color,
            percentage: g::Optional::Some(v::Percentage::new(weight.unwrap_or(remainder))),
        })
        .collect::<Vec<_>>();
    v::Color::ColorMix(Box::new(GenericColorMix {
        interpolation,
        items: items.into(),
        kind: ColorMixKind::Css,
    }))
}

/// Channel calculations admit unitless numbers and one context-specific
/// dimension. For example, a Lab a-axis percentage has reference range 125.
pub fn channel_math(node: Math, reference: f32) -> f32 {
    match node.resolve() {
        Ok(Leaf::Number(number)) => number.value(),
        Ok(Leaf::Percentage(percentage)) => percentage.get() * reference,
        Ok(Leaf::Angle(angle)) => angle.degrees(),
        _ => 0.,
    }
}

/// This is the CSS named-color table, indexed only by identifiers validated
/// during compilation. A color name is an atom, never a declaration to parse.
pub fn named_color(name: &str) -> v::Color {
    let (_, (r, g, b)) = cssparser::color::all_named_colors()
        .find(|(keyword, _)| *keyword == name)
        .expect("valid named color");
    rgba(r, g, b, 1.)
}

pub fn font_name(name: &str, quoted: bool) -> font::FamilyName {
    use style::values::computed::font::{FamilyName, FontFamilyNameSyntax};
    FamilyName {
        name: name.into(),
        syntax: if quoted {
            FontFamilyNameSyntax::Quoted
        } else {
            FontFamilyNameSyntax::Identifiers
        },
    }
}

pub fn face(name: &str, quoted: bool) -> Face {
    Face::FamilyName(font_name(name, quoted))
}

pub fn family(faces: Vec<Face>) -> v::FontFamily {
    use style::values::computed::font::FontFamilyList;
    v::FontFamily::Values(FontFamilyList {
        list: style::ArcSlice::from_iter(faces.into_iter()),
    })
}

pub fn linear(direction: Direction, items: Vec<Stop>, repeating: bool) -> v::Image {
    use g::image::GradientCompatMode;
    let flags = gradient_flags(repeating);
    v::Image::Gradient(Box::new(v::image::Gradient::Linear {
        direction,
        color_interpolation_method: style::color::mix::ColorInterpolationMethod::srgb(),
        items: items.into(),
        flags,
        compat_mode: GradientCompatMode::Modern,
    }))
}

fn numeric(node: Math, nonnegative: bool) -> v::CalcNumeric {
    use style_traits::values::specified::AllowedNumericType;
    let clamping_mode = if nonnegative {
        AllowedNumericType::NonNegative
    } else {
        AllowedNumericType::All
    };
    v::CalcNumeric {
        node,
        clamping_mode,
    }
}

pub fn calc(node: Math, nonnegative: bool) -> Distance {
    Distance::Calc(Box::new(v::CalcLengthPercentage(numeric(
        node,
        nonnegative,
    ))))
}

pub fn calc_number(node: Math, nonnegative: bool) -> v::Number {
    v::Number::new_calc(Box::new(numeric(node, nonnegative)))
}

pub fn calc_angle(node: Math) -> v::Angle {
    v::Angle::new_calc(Box::new(numeric(node, false)))
}

pub fn calc_time(node: Math, duration: bool) -> v::Time {
    v::Time::new_calc(Box::new(numeric(node, duration)))
}

pub fn linear_easing(stops: Vec<(f32, Option<f32>)>) -> v::TimingFunction {
    let mut curve = style::piecewise_linear::PiecewiseLinearFunctionBuilder::default();
    for (output, input) in stops {
        curve.push(output, input);
    }
    v::TimingFunction::LinearFunction(curve.build())
}

/// CSS integer calculations round ties toward positive infinity and clamp
/// to the property's range after resolving the entire arithmetic tree.
pub fn calc_integer(node: Math, min: i32, max: i32) -> i32 {
    let rounded = (f64::from(fraction(node)) + 0.5).floor();
    (rounded as i32).clamp(min, max)
}

pub fn fraction_leaf(value: f32) -> Math {
    let hint = g::Optional::Some(style::typed_om::NumericBaseType::Percent);
    Math::Leaf(Leaf::Percentage(g::calc::CalcPercentageLeaf::new(
        value, hint,
    )))
}

/// These trees contain only numbers, percentages and absolute angles.
/// They can be resolved without the document's styling context.
pub fn fraction(node: Math) -> f32 {
    let value = match node.resolve() {
        Ok(Leaf::Number(number)) => number.value(),
        Ok(Leaf::Percentage(percentage)) => percentage.get(),
        _ => return 0.0,
    };
    if value.is_nan() { 0.0 } else { value }
}

pub fn calc_length(node: Math, nonnegative: bool) -> v::Length {
    v::Length::new_calc(Box::new(v::CalcLengthPercentage(numeric(
        node,
        nonnegative,
    ))))
}

/// The compiler converts media-relative lengths to CSS pixels before
/// passing this tree to Stylo. Indeterminate queries compare as false.
pub fn media_length(node: Math) -> f32 {
    match node.resolve() {
        Ok(Leaf::Length(length)) => length
            .to_computed_pixel_length_without_context()
            .unwrap_or(f32::NAN),
        _ => f32::NAN,
    }
}

pub fn percent_leaf(value: f32) -> Math {
    let hint = g::Optional::Some(style::typed_om::NumericBaseType::Length);
    Math::Leaf(Leaf::Percentage(g::calc::CalcPercentageLeaf::new(
        value, hint,
    )))
}

pub fn track_repeat(
    count: RepeatCount<v::Integer>,
    sizes: Vec<v::TrackSize>,
    names: &[&[&str]],
) -> TrackListValue<Distance, v::Integer> {
    TrackListValue::TrackRepeat(TrackRepeat {
        count,
        line_names: line_names(names),
        track_sizes: sizes.into(),
    })
}

pub fn tracks(
    values: Vec<TrackListValue<Distance, v::Integer>>,
    auto_repeat_index: usize,
    names: &[&[&str]],
) -> v::GridTemplateComponent {
    let line_names = line_names(names);
    v::GridTemplateComponent::TrackList(Box::new(v::TrackList {
        auto_repeat_index,
        line_names,
        values: values.into(),
    }))
}

pub fn reset(shorthand: Short, keyword: Wide, important: bool) -> Declarations {
    shorthand
        .longhands()
        .map(|id| (P::css_wide_keyword(id, keyword), important))
        .collect()
}

pub fn animation(name: &str) -> v::AnimationName {
    v::AnimationName(KeyframesName::from_ident(name))
}

pub fn has(relative: Selectors) -> Part {
    use selectors::parser::{
        RelativeSelector, RelativeSelectorCombinatorCount, RelativeSelectorMatchHint,
    };
    Part::Has(
        relative
            .slice()
            .iter()
            .map(|selector| {
                let mut result = RelativeSelector {
                    selector: selector.clone(),
                    match_hint: RelativeSelectorMatchHint::InSubtree,
                };
                result.match_hint = RelativeSelectorCombinatorCount::new(&result).get_match_hint();
                result
            })
            .collect(),
    )
}

struct CheckRelatives;

impl selectors::visitor::SelectorVisitor for CheckRelatives {
    type Impl = SelectorImpl;

    fn visit_relative_selector_list(
        &mut self,
        _: &[selectors::parser::RelativeSelector<Self::Impl>],
    ) -> bool {
        // Stop the walk on the first relative list, including inside :is().
        false
    }
}

fn has_relatives(list: &Selectors) -> bool {
    list.slice()
        .iter()
        .any(|selector| !selector.visit(&mut CheckRelatives))
}

fn uses_relatives(rules: &[Rule]) -> bool {
    rules.iter().any(|rule| match rule {
        Rule::Style(list, ..) => has_relatives(list),
        Rule::Scope(start, end, children, ..) => {
            start.as_ref().is_some_and(has_relatives)
                || end.as_ref().is_some_and(has_relatives)
                || uses_relatives(children)
        }
        Rule::Media(_, children) | Rule::Layer(_, children, ..) | Rule::Container(_, children) => {
            uses_relatives(children)
        }
        _ => false,
    })
}

/// Blitz's ordinary attribute invalidation does not revisit an ancestor
/// matched through :has(). Run after a mutation batch, before resolve. Stylo
/// records exactly which elements it considered as relative selector anchors.
pub fn invalidate_relatives(doc: &mut BaseDocument, sheet: &Sheet) {
    use selectors::matching::ElementSelectorFlags as Flags;
    if !uses_relatives(&sheet.0) {
        return;
    }
    let Some(root) = doc.try_root_element().map(|node| node.id) else {
        return;
    };
    let mut todo = vec![root];
    while let Some(id) = todo.pop() {
        let Some(node) = doc.get_node(id) else {
            continue;
        };
        todo.extend(node.children.iter().copied());
        let Some(element) = node.element_data() else {
            continue;
        };
        let flags = element.selector_flags.get();
        let (anchor, hint) = if flags.contains(Flags::ANCHORS_RELATIVE_SELECTOR_NON_SUBJECT) {
            // A non-subject anchor can change descendants or a later
            // sibling. Revisit its parent's subtree for both cases.
            let parent = node
                .parent_node()
                .filter(|p| p.element_data().is_some())
                .map(|p| p.id)
                .unwrap_or(id);
            (
                parent,
                RestyleHint::RESTYLE_SELF | RestyleHint::RESTYLE_DESCENDANTS,
            )
        } else if flags.contains(Flags::ANCHORS_RELATIVE_SELECTOR) {
            (id, RestyleHint::RESTYLE_SELF)
        } else {
            continue;
        };
        if let Some(target) = doc.get_node_mut(anchor) {
            target.set_restyle_hint(hint);
        }
    }
}

pub fn keyword_size(kw: v::font::FontSizeKeyword) -> v::FontSize {
    v::FontSize::Keyword(v::font::KeywordInfo {
        kw,
        ..v::font::KeywordInfo::medium()
    })
}

pub fn outline_offset(px: f32) -> v::BorderSideOffset {
    use style::values::computed::{CSSPixelLength, ToComputedValue};
    v::BorderSideOffset::from_computed_value(&CSSPixelLength::new(px).into())
}

pub fn filter_factor(amount: f32) -> v::effects::FilterFactor {
    use style::values::computed::ToComputedValue;
    v::effects::FilterFactor::from_computed_value(&amount)
}

pub fn cyclic_markers(items: &[&str]) -> v::ListStyleType {
    use style::counter_style::{Symbol, Symbols, SymbolsType};
    let symbols = items.iter().map(|s| Symbol::String((*s).to_owned().into()));
    v::ListStyleType(CounterStyle::Symbols {
        ty: SymbolsType::Cyclic,
        symbols: Symbols(style::ArcSlice::from_iter(symbols)),
    })
}

pub fn strings(items: &[&str]) -> v::Content {
    v::Content::Items(g::counters::GenericContentItems {
        items: items
            .iter()
            .map(|text| g::counters::ContentItem::String((*text).to_owned().into()))
            .collect(),
        alt_start: items.len(),
    })
}

fn line_names(lines: &[&[&str]]) -> style::OwnedSlice<style::OwnedSlice<CustomIdent>> {
    lines
        .iter()
        .map(|line| line.iter().map(|s| CustomIdent((*s).into())).collect())
        .collect()
}

pub fn grid_areas(rows: &[&[&str]], boxes: &[(&str, u32, u32, u32, u32)]) -> v::GridTemplateAreas {
    use v::position::{NamedArea, TemplateAreas, TemplateAreasArc, UnsignedRange};
    let areas = boxes
        .iter()
        .map(|&(name, top, bottom, left, right)| NamedArea {
            name: name.into(),
            rows: UnsignedRange {
                start: top,
                end: bottom,
            },
            columns: UnsignedRange {
                start: left,
                end: right,
            },
        })
        .collect();
    let width = rows.first().map_or(0, |row| row.len() as u32);
    let strings = rows.iter().map(|row| row.join(" ").into()).collect();
    v::GridTemplateAreas::Areas(TemplateAreasArc(Arc::new(TemplateAreas {
        areas,
        strings,
        width,
    })))
}

/// The compiler accepts a closed set of data URI media types. Construct a URL
/// for the network provider without invoking any CSS parser or URL resolver.
pub fn data_uri(url: &str) -> style::url::SpecifiedUrl {
    style::url::SpecifiedUrl::for_cascade(Arc::new(url.parse().expect("validated data URI")))
}

pub fn font_file(data: &str, format: font::FontFaceSourceFormatKeyword) -> font::Source {
    font::Source::Url(font::UrlSource {
        url: data_uri(data),
        format_hint: Some(font::FontFaceSourceFormat::Keyword(format)),
        tech_flags: font::FontFaceSourceTechFlags::empty(),
    })
}

/// Preserve the authored interpolation space in Stylo. Whether a backend
/// uses it when painting between adjacent stops is renderer-dependent.
pub fn interpolate_gradient(mut image: v::Image, method: Interpolation) -> v::Image {
    use v::image::Gradient;
    if let v::Image::Gradient(gradient) = &mut image {
        let (Gradient::Linear {
            color_interpolation_method,
            ..
        }
        | Gradient::Radial {
            color_interpolation_method,
            ..
        }
        | Gradient::Conic {
            color_interpolation_method,
            ..
        }) = &mut **gradient;
        *color_interpolation_method = method;
    }
    image
}

fn gradient_flags(repeating: bool) -> g::image::GradientFlags {
    use g::image::GradientFlags;
    let mut flags = GradientFlags::HAS_DEFAULT_COLOR_INTERPOLATION_METHOD;
    flags.set(GradientFlags::REPEATING, repeating);
    flags
}

pub fn radial(
    shape: v::image::EndingShape,
    position: v::Position,
    items: Vec<Stop>,
    repeating: bool,
) -> v::Image {
    v::Image::Gradient(Box::new(v::image::Gradient::Radial {
        shape,
        position,
        color_interpolation_method: style::color::mix::ColorInterpolationMethod::srgb(),
        items: items.into(),
        flags: gradient_flags(repeating),
        compat_mode: g::image::GradientCompatMode::Modern,
    }))
}

pub fn conic(
    angle: v::Angle,
    position: v::Position,
    items: Vec<AngularStop>,
    repeating: bool,
) -> v::Image {
    v::Image::Gradient(Box::new(v::image::Gradient::Conic {
        angle,
        position,
        color_interpolation_method: style::color::mix::ColorInterpolationMethod::srgb(),
        items: items.into(),
        flags: gradient_flags(repeating),
    }))
}
