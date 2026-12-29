//! CSSOM View uses transformed fragments for client bounds and the original
//! border box for offsetWidth and offsetHeight.
use blitz_dom::{BaseDocument, BoundingRect, Node, NodeId};
use euclid::default::{Point2D, Size2D};
use peniko::kurbo::{Affine, Rect, Vec2};
use style::values::computed::{CSSPixelLength, TransformBox};

pub(crate) struct Bounds {
    pub client: BoundingRect,
    pub layout: BoundingRect,
}

impl Bounds {
    pub(crate) const EMPTY: Self = {
        let rect = BoundingRect {
            x: 0.,
            y: 0.,
            width: 0.,
            height: 0.,
        };
        Self {
            client: rect,
            layout: rect,
        }
    };
}

fn css_transform(doc: &BaseDocument, node: &Node) -> Option<Affine> {
    let raw = node.unrounded_layout();
    let painted = node.final_layout();
    if raw.size == painted.size && raw.padding == painted.padding && raw.border == painted.border {
        // Cached paint matrices have translations in backing pixels.
        let [a, b, c, d, x, y] = node.transform().as_deref()?.as_coeffs();
        let scale = doc.viewport().scale_f64();
        return Some(Affine::new([a, b, c, d, x / scale, y / scale]));
    }
    // A rounded reference box changes percentage translations and transform
    // origins. Resolve the same Stylo values in unrounded CSS pixels.
    let styles = node.primary_styles()?;
    let props = styles.get_box();
    if !props.has_transform_or_perspective() {
        return None;
    }
    let placer = if node.is_root_element() {
        node
    } else {
        doc.get_node(node.containing_block()?)?
    };
    let mode = placer.layout_data().writing_mode;
    let (mut width, mut height) = if mode.is_vertical() {
        (raw.size.height, raw.size.width)
    } else {
        (raw.size.width, raw.size.height)
    };
    let (mut x, mut y) = (0., 0.);
    if matches!(
        props.transform_box,
        TransformBox::ContentBox | TransformBox::FillBox
    ) {
        let p = raw.border + raw.padding;
        // Taffy stores the unrounded edges in the placer's writing mode.
        let (left, top, right, bottom) = if mode.is_vertical_lr() {
            (p.top, p.left, p.bottom, p.right)
        } else if mode.is_vertical() {
            (p.bottom, p.left, p.top, p.right)
        } else {
            (p.left, p.top, p.right, p.bottom)
        };
        (x, y) = (left, top);
        width = (width - left - right).max(0.);
        height = (height - top - bottom).max(0.);
    }
    let reference = euclid::default::Rect::new(
        Point2D::new(CSSPixelLength::new(x), CSSPixelLength::new(y)),
        Size2D::new(CSSPixelLength::new(width), CSSPixelLength::new(height)),
    );
    blitz_dom::resolve_2d_transform(props, reference)
}

fn transformed(rect: BoundingRect, matrix: Affine) -> BoundingRect {
    let bounds = matrix.transform_rect_bbox(Rect::from_origin_size(
        (rect.x, rect.y),
        (rect.width, rect.height),
    ));
    BoundingRect {
        x: bounds.x0,
        y: bounds.y0,
        width: bounds.width(),
        height: bounds.height(),
    }
}

pub(crate) fn bounds(doc: &BaseDocument, id: NodeId) -> Option<Bounds> {
    let node = doc.get_node(id)?;
    if !node.has_boxes() {
        return Some(Bounds::EMPTY);
    }
    let mut layout = doc.get_client_bounding_rect(id)?;
    let fragments = doc.inline_fragment_rects(id);
    let mut current = if fragments.is_some() {
        // A non-atomic span shares its inline root's coordinate system.
        node.inline_root_ancestor()?.id
    } else {
        // Blitz subtracts the node's own content scroll as well as ancestor
        // scroll. Its border box stays put when its contents scroll.
        layout.x += node.scroll_offset().x;
        layout.y += node.scroll_offset().y;
        id
    };
    let mut matrix = Affine::IDENTITY;
    loop {
        let frame = doc.get_node(current)?;
        if let Some(local) = css_transform(doc, frame) {
            let origin = if current == id {
                Vec2::new(layout.x, layout.y)
            } else {
                let anchor = doc.get_client_bounding_rect(current)?;
                let scroll = frame.scroll_offset();
                Vec2::new(anchor.x + scroll.x, anchor.y + scroll.y)
            };
            // Compose all the matrices before taking axis-aligned bounds.
            matrix = local.pre_translate(-origin).then_translate(origin) * matrix;
        }
        let Some(parent) = frame.containing_block() else {
            break;
        };
        current = parent;
    }
    let client = if matrix == Affine::IDENTITY {
        layout
    } else if let Some(fragments) = fragments {
        fragments
            .map(|fragment| transformed(fragment, matrix))
            .reduce(BoundingRect::union)?
    } else {
        transformed(layout, matrix)
    };
    Some(Bounds { client, layout })
}
