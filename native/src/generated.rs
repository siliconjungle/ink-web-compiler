// Small compiled fixture for cargo run. The compiler replaces this file in
// the exported Cargo project.
use ink_web_render::{Program, StyleBook, V};
pub fn program() -> Program {
    Program {
        title: "Ink",
        start: |cx| {
            Ok(cx.component(
                V::Lit("h1"),
                cx.object(&[("children", V::Lit("Compiled by Ink"))]),
            ))
        },
        styles: || Ok(StyleBook::default()),
    }
}
