//! Size-query conditions over the host's actual content boxes. Stylo's Servo
//! TElement bridge in this Blitz version does not supply query_container_size.
//! Keep the condition outside the stylesheet and let Stylo match and cascade
//! the original selectors with a zero-specificity private guard.
use super::{AttrOp, AttrTest, Case, Part, Rule, Selector, Sheet, selectors, v};
use ::selectors::attr::{AttrSelectorWithOptionalNamespace, NamespaceConstraint};
use blitz_dom::{BaseDocument, NodeId, QualName};
use std::fmt::Write;
use style::invalidation::element::restyle_hints::RestyleHint;
use style::servo_arc::Arc;

const NS: &str = "urn:ink-web:container-query";
pub(super) const NAME: &str = "ink-container-match";

#[derive(Clone, Copy)]
pub enum Axis {
    Width,
    Height,
    Inline,
    Block,
}

pub struct Metrics {
    pub width: f32,
    pub height: f32,
    pub inline_size: f32,
    pub block_size: f32,
    pub em: f32,
    pub rem: f32,
    pub viewport_width: f32,
    pub viewport_height: f32,
}

#[derive(Clone, Copy)]
pub struct Query {
    pub id: u32,
    pub name: Option<&'static str>,
    pub axes: &'static [Axis],
    pub test: fn(&Metrics) -> bool,
}

impl Query {
    fn eligible(&self, ty: v::ContainerType, vertical: bool) -> bool {
        ty.contains(v::ContainerType::SIZE)
            || ty.contains(v::ContainerType::INLINE_SIZE)
                && self.axes.iter().all(|axis| match axis {
                    Axis::Width => !vertical,
                    Axis::Height => vertical,
                    Axis::Inline => true,
                    Axis::Block => false,
                })
    }
}

pub fn guard(id: u32, pseudo: bool) -> Part {
    let flag = Part::AttributeOther(Box::new(AttrSelectorWithOptionalNamespace {
        namespace: Some(NamespaceConstraint::Specific(("ink".into(), NS.into()))),
        local_name: NAME.into(),
        local_name_lower: NAME.into(),
        operation: AttrTest::WithValue {
            operator: AttrOp::Includes,
            value: format!("{}{}", if pseudo { 'p' } else { 'd' }, id)
                .as_str()
                .into(),
            case_sensitivity: Case::CaseSensitive,
        },
    }));
    Part::Where(selectors(vec![Selector::from_components(vec![flag])]))
}

pub struct Queries(Vec<Query>);

impl Queries {
    pub fn new(sheet: &Sheet) -> Self {
        fn collect(rules: &[Rule], list: &mut Vec<Query>) {
            for rule in rules {
                match rule {
                    Rule::Container(query, children) => {
                        list.push(*query);
                        collect(children, list);
                    }
                    Rule::Scope(_, _, children, ..)
                    | Rule::Layer(_, children, ..)
                    | Rule::Media(_, children) => collect(children, list),
                    _ => {}
                }
            }
        }
        let mut list = Vec::new();
        collect(&sheet.0, &mut list);
        Self(list)
    }

    /// Resolve at the current frame time. Cascading a parent query can
    /// resize a nested container, so repeat only when answers changed.
    pub fn settle(&self, doc: &mut BaseDocument) -> crate::Result<bool> {
        if self.0.is_empty() {
            return Ok(false);
        }
        // An element mounted during this style update has no before-change
        // style. Preserve that distinction across measurement passes so a
        // provisional match cannot start a transition on first paint.
        let mut fresh = Vec::new();
        let mut stack = doc
            .try_root_element()
            .map(|root| vec![root.id])
            .unwrap_or_default();
        while let Some(id) = stack.pop() {
            if let Some(node) = doc.get_node(id)
                && node.element_data().is_some()
            {
                if node.primary_styles().is_none() {
                    fresh.push(id);
                }
                stack.extend(node.children.iter().copied());
            }
        }
        for pass in 0..32 {
            doc.resolve_at_frame_time();
            if !self.sync(doc) {
                return Ok(pass != 0);
            }
            for &id in &fresh {
                if let Some(node) = doc.get_node_mut(id) {
                    if let Some(data) = node.try_stylo_element_data_mut()
                        && let Some(mut data) = data.get_mut()
                        && let Some(previous) = data.styles.primary.as_mut()
                    {
                        // Stylo skips transitions from unrendered boxes.
                        // Detach this node's copy, leaving all style-sharing
                        // caches intact, and rematch from the authored rules.
                        Arc::make_mut(previous)
                            .mutate_box()
                            .set_display(v::Display::None);
                        data.styles.pseudos = Default::default();
                    }
                    node.set_restyle_hint(RestyleHint::RESTYLE_SELF);
                }
            }
        }
        Err("Container layout did not stabilize in 32 passes".into())
    }

    fn sync(&self, doc: &mut BaseDocument) -> bool {
        let Some(root) = doc.try_root_element() else {
            return false;
        };
        let rem = root.primary_styles().map_or(16., |style| {
            style.slow_clone_font_size().computed_size().px()
        });
        let (viewport_width, viewport_height) = doc.viewport().logical_size();
        let name = QualName::new(None, NS.into(), NAME.into());
        let mut changes = Vec::new();
        // The closest eligible ancestor wins even when its condition is
        // false. Restore each prior answer on leaving the container.
        enum Step {
            Visit(NodeId),
            Restore(Vec<(usize, bool)>),
        }
        let mut stack = vec![Step::Visit(root.id)];
        let mut answers = vec![false; self.0.len()];
        let emit = |answers: &[bool], prefix: char, out: &mut String| {
            for (query, matched) in self.0.iter().zip(answers) {
                if *matched {
                    let _ = write!(out, "{prefix}{} ", query.id);
                }
            }
        };
        while let Some(step) = stack.pop() {
            let id = match step {
                Step::Restore(old) => {
                    for (index, value) in old {
                        answers[index] = value;
                    }
                    continue;
                }
                Step::Visit(id) => id,
            };
            let Some(node) = doc.get_node(id) else {
                continue;
            };
            if node.element_data().is_none() {
                continue;
            }
            let mut flags = String::new();
            emit(&answers, 'd', &mut flags);
            let mut prior = Vec::new();
            if let Some(style) = node.primary_styles() {
                let style_box = style.get_box();
                let kind = *style_box.get_container_type();
                if kind.intersects(v::ContainerType::SIZE | v::ContainerType::INLINE_SIZE) {
                    let vertical = style.writing_mode.is_vertical();
                    let display = style_box.get_display();
                    let principal =
                        !display.is_none() && !display.is_contents() && !display.is_inline_flow();
                    let layout = node.unrounded_layout();
                    let width = (layout.content_box_width() - layout.scrollbar_size.width).max(0.);
                    let height =
                        (layout.content_box_height() - layout.scrollbar_size.height).max(0.);
                    let metrics = Metrics {
                        width,
                        height,
                        inline_size: if vertical { height } else { width },
                        block_size: if vertical { width } else { height },
                        em: style.slow_clone_font_size().computed_size().px(),
                        rem,
                        viewport_width,
                        viewport_height,
                    };
                    let names = style_box.get_container_name();
                    for (i, query) in self.0.iter().enumerate() {
                        if !query.eligible(kind, vertical)
                            || query
                                .name
                                .is_some_and(|name| !names.0.iter().any(|s| &*s.0 == name))
                        {
                            continue;
                        }
                        let answer = principal && (query.test)(&metrics);
                        if answers[i] != answer {
                            prior.push((i, answers[i]));
                            answers[i] = answer;
                        }
                    }
                }
            }
            // Generated pseudo-elements can query their originating element.
            emit(&answers, 'p', &mut flags);
            let previous = node
                .attrs()
                .and_then(|attrs| attrs.iter().find(|a| a.name == name))
                .map(|a| a.value.as_str())
                .unwrap_or_default();
            if previous != flags {
                changes.push((id, flags));
            }
            if !prior.is_empty() {
                stack.push(Step::Restore(prior));
            }
            stack.extend(node.children.iter().rev().copied().map(Step::Visit));
        }
        if changes.is_empty() {
            return false;
        }
        let mut mutation = doc.mutate();
        for (id, flags) in changes {
            if flags.is_empty() {
                mutation.clear_attribute(id, name.clone());
            } else {
                mutation.set_attribute(id, name.clone(), &flags);
            }
        }
        true
    }
}
