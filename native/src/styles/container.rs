//! Query predicates and Stylo's container units use the same content boxes.
//! Keep the predicate outside the stylesheet and let Stylo match and cascade
//! the original selectors with a zero-specificity private guard.
use super::{AttrOp, AttrTest, Case, Part, Rule, Selector, Sheet, selectors, v};
use ::selectors::attr::{AttrSelectorWithOptionalNamespace, NamespaceConstraint};
use blitz_dom::{BaseDocument, NodeId, QualName};
use std::collections::HashMap;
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
    pub ancestor_width: f32,
    pub ancestor_height: f32,
    pub ancestor_inline: f32,
    pub ancestor_block: f32,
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

#[derive(Clone, Copy, PartialEq)]
struct ContainerSize {
    content: Option<(f32, f32)>,
    kind: v::ContainerType,
    vertical: bool,
}

impl Sheet {
    /// Include container sizes in invalidation when a declaration uses
    /// container-relative units, even in inline styles or keyframes.
    pub fn with_container_units(mut self) -> Self {
        self.0.push(Rule::ContainerUnits);
        self
    }
}

pub struct Queries {
    conditions: Vec<Query>,
    sizes: Option<HashMap<NodeId, ContainerSize>>,
}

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
        Self {
            conditions: list,
            sizes: sheet
                .0
                .iter()
                .any(|r| matches!(r, Rule::ContainerUnits))
                .then(HashMap::new),
        }
    }

    /// Resolve at the current frame time. Cascading a parent query can
    /// resize a nested container, so repeat only when answers changed.
    pub fn settle(&mut self, doc: &mut BaseDocument) -> crate::Result<bool> {
        if self.conditions.is_empty() && self.sizes.is_none() {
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

    fn sync(&mut self, doc: &mut BaseDocument) -> bool {
        let Some(root) = doc.try_root_element() else {
            return false;
        };
        let rem = root.primary_styles().map_or(16., |style| {
            style.slow_clone_font_size().computed_size().px()
        });
        let (viewport_width, viewport_height) = doc.viewport().logical_size();
        let name = QualName::new(None, NS.into(), NAME.into());
        let mut changes = Vec::new();
        let mut sizes = self
            .sizes
            .as_ref()
            .map(|old| HashMap::with_capacity(old.len()));
        // The closest eligible ancestor wins even when its condition is
        // false. Restore each prior answer on leaving the container.
        enum Step {
            Visit(NodeId, f32, f32),
            Restore(Vec<(usize, bool)>),
        }
        let mut stack = vec![Step::Visit(root.id, viewport_width, viewport_height)];
        let mut answers = vec![false; self.conditions.len()];
        let emit = |answers: &[bool], prefix: char, out: &mut String| {
            for (query, matched) in self.conditions.iter().zip(answers) {
                if *matched {
                    let _ = write!(out, "{prefix}{} ", query.id);
                }
            }
        };
        while let Some(step) = stack.pop() {
            let (id, mut ancestor_width, mut ancestor_height) = match step {
                Step::Restore(old) => {
                    for (index, value) in old {
                        answers[index] = value;
                    }
                    continue;
                }
                Step::Visit(id, w, h) => (id, w, h),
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
                    let content = node.query_container_content_box(style_box.get_display());
                    if let Some(current) = &mut sizes {
                        current.insert(
                            id,
                            ContainerSize {
                                content,
                                kind,
                                vertical,
                            },
                        );
                    }
                    let (width, height) = content.unwrap_or_default();
                    let metrics = Metrics {
                        width,
                        height,
                        inline_size: if vertical { height } else { width },
                        block_size: if vertical { width } else { height },
                        em: style.slow_clone_font_size().computed_size().px(),
                        rem,
                        viewport_width,
                        viewport_height,
                        ancestor_width,
                        ancestor_height,
                        ancestor_inline: if vertical {
                            ancestor_height
                        } else {
                            ancestor_width
                        },
                        ancestor_block: if vertical {
                            ancestor_width
                        } else {
                            ancestor_height
                        },
                    };
                    let names = style_box.get_container_name();
                    for (i, query) in self.conditions.iter().enumerate() {
                        if !query.eligible(kind, vertical)
                            || query
                                .name
                                .is_some_and(|name| !names.0.iter().any(|s| &*s.0 == name))
                        {
                            continue;
                        }
                        let answer = content.is_some() && (query.test)(&metrics);
                        if answers[i] != answer {
                            prior.push((i, answers[i]));
                            answers[i] = answer;
                        }
                    }
                    // A length in a condition is computed on the query
                    // container itself. Its own box is available only to its
                    // descendants. Each physical axis can have a different
                    // nearest size container, independent of query names.
                    if content.is_some() {
                        if !vertical || kind.contains(v::ContainerType::SIZE) {
                            ancestor_width = width;
                        }
                        if vertical || kind.contains(v::ContainerType::SIZE) {
                            ancestor_height = height;
                        }
                    }
                }
            }
            // Generated pseudo-elements can query their originating element.
            emit(&answers, 'p', &mut flags);
            if !self.conditions.is_empty() {
                let previous = node
                    .attrs()
                    .and_then(|attrs| attrs.iter().find(|a| a.name == name))
                    .map(|a| a.value.as_str())
                    .unwrap_or_default();
                if previous != flags {
                    changes.push((id, flags));
                }
            }
            if !prior.is_empty() {
                stack.push(Step::Restore(prior));
            }
            stack.extend(
                node.children
                    .iter()
                    .rev()
                    .map(|&id| Step::Visit(id, ancestor_width, ancestor_height)),
            );
        }
        // Recompute dependent lengths even if no boolean breakpoint changed.
        // A former container that lost its type also invalidates its subtree.
        let mut resized = false;
        if let (Some(old), Some(current)) = (&mut self.sizes, sizes) {
            for id in current
                .keys()
                .chain(old.keys().filter(|id| !current.contains_key(id)))
            {
                if old.get(id) != current.get(id)
                    && let Some(node) = doc.get_node_mut(*id)
                {
                    node.set_restyle_hint(RestyleHint::restyle_subtree());
                    resized = true;
                }
            }
            *old = current;
        }
        if changes.is_empty() {
            return resized;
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
