//! Compiled responsive images. Each candidate carries its embedded URL,
//! resource width (zero for density descriptors), nominal resolution and
//! the intrinsic pixel dimensions obtained by the compiler.
//! The document selects again when a viewport or component changes.
use crate::{Cx, V, styles::Media, value::Data};

pub(crate) type Candidates = &'static [(&'static str, f32, f32, f32, f32)];

#[derive(Clone, Copy)]
pub(crate) enum Hint {
    Candidates(Candidates),
    Media(fn(&Media) -> bool),
    Sizes(fn(&Media) -> f32),
}

impl Cx {
    pub fn image_candidates(&self, text: &'static str, urls: Candidates) -> V {
        self.alloc(Data::ImageHint(text, Hint::Candidates(urls)))
    }
    pub fn image_sizes(&self, text: &'static str, measure: fn(&Media) -> f32) -> V {
        self.alloc(Data::ImageHint(text, Hint::Sizes(measure)))
    }
    pub fn image_media(&self, text: &'static str, matches: fn(&Media) -> bool) -> V {
        self.alloc(Data::ImageHint(text, Hint::Media(matches)))
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Source {
    urls: Candidates,
    query: Option<fn(&Media) -> bool>,
    size: Option<fn(&Media) -> f32>,
}

impl Source {
    pub(crate) fn insert(&mut self, hint: Hint) {
        match hint {
            Hint::Candidates(list) => self.urls = list,
            Hint::Media(query) => self.query = Some(query),
            Hint::Sizes(source_size) => self.size = Some(source_size),
        }
    }
    pub(crate) fn eligible(&self, media: &Media, kind: Option<&str>) -> bool {
        !self.urls.is_empty()
            && self.query.is_none_or(|query| query(media))
            && kind.is_none_or(|kind| {
                matches!(
                    kind.split(';')
                        .next()
                        .unwrap_or_default()
                        .trim()
                        .to_ascii_lowercase()
                        .as_str(),
                    "" | "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/svg+xml"
                )
            })
    }
    pub(crate) fn select<'a>(
        &self,
        media: &Media,
        fallback: Option<&'a str>,
    ) -> Option<(&'a str, f32, f32)> {
        if self.urls.is_empty() {
            return None;
        }
        let size = self.size.map_or(media.width, |f| f(media)).max(0.);
        let density = media.scale;
        // Pick the least dense qualifying resource. If none qualify, use
        // the densest available one. A tie keeps the first authored entry.
        let mut best: Option<(&str, f32, f32, f32)> = None;
        let mut offer = |url, resolution: f32, width: f32, height: f32| {
            let better = best.is_none_or(|(_, old, _, _)| {
                if old >= density {
                    resolution >= density && resolution < old
                } else {
                    resolution > old
                }
            });
            if better {
                best = Some((url, resolution, width, height));
            }
        };
        let mut include_default = true;
        for &(url, w, x, width, height) in self.urls {
            if w > 0. || x == 1. {
                include_default = false;
            }
            offer(url, if w > 0. { w / size } else { x }, width, height);
        }
        if include_default && let Some(url) = fallback.filter(|s| !s.is_empty()) {
            offer(url, 1., 0., 0.);
        }
        best.map(|(url, density, w, h)| {
            if density > 0. {
                (url, w / density, h / density)
            } else {
                (url, 0., 0.)
            }
        })
    }
}
