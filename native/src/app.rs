//! Hosts Rust entry points with either a virtual clock or a native window.
use crate::{
    Offline, Program, Result, STYLE_DEFAULTS, Screen, StyleBook, V, events::Dispatch, styles,
    tree::Tree, value::Session,
};
use blitz_dom::{
    BaseDocument, DocGuard, DocGuardMut, Document, DocumentConfig, EventDriver, UserAgentStylesheet,
};
use blitz_traits::{
    events::{DomEvent, UiEvent, UiEventData},
    time::Timestamp,
};
use std::{
    task::Context,
    time::{Duration, Instant},
};

pub(crate) struct App {
    pub dom: BaseDocument,
    pub cx: Session,
    tree: Tree,
    root: V,
    space_down: Option<blitz_dom::NodeId>,
    focus_ring: styles::FocusRing,
    containers: styles::container::Queries,
    book: StyleBook,
    error: Option<String>,
    start: Option<Instant>,
    alarm: crate::alarm::Alarm,
    viewport: Option<(u32, u32, bool, u32)>,
}

impl App {
    pub(crate) fn new(program: Program, screen: Screen, headless: bool) -> Result<Self> {
        let dom = BaseDocument::new(DocumentConfig {
            ua_stylesheets: vec![
                UserAgentStylesheet::default_sheet(),
                UserAgentStylesheet::parse(STYLE_DEFAULTS),
            ],
            base_url: Some("https://ink.invalid/".into()),
            viewport: Some(screen.viewport()?),
            net_provider: Some(std::sync::Arc::new(Offline)),
            ..Default::default()
        });
        let cx = Session::default();
        cx.width.set(screen.width);
        cx.height.set(screen.height);
        let root = (program.start)(&cx)?;
        let root = if cx.is_function(root) {
            cx.component(root, cx.object(&[]))
        } else {
            root
        };
        let book = (program.styles)()?;
        let mut app = Self {
            dom,
            cx,
            root,
            containers: styles::container::Queries::new(&book.sheet),
            book,
            error: None,
            tree: Tree::default(),
            space_down: None,
            focus_ring: Default::default(),
            start: (!headless).then(Instant::now),
            alarm: Default::default(),
            viewport: None,
        };
        app.refresh(false)?;
        Ok(app)
    }
    pub fn clock_now(&self) -> Timestamp {
        Timestamp::from_duration(Duration::from_millis(self.cx.now.get()))
    }
    pub fn check(&self) -> Result<()> {
        if let Some(error) = &self.error {
            return Err(error.clone().into());
        }
        Ok(())
    }
    fn refresh(&mut self, event: bool) -> Result<bool> {
        self.check()?;
        let screen = self.dom.viewport();
        let (w, h) = screen.logical_size();
        let signature = (
            w.round() as u32,
            h.round() as u32,
            matches!(screen.color_scheme, blitz_traits::shell::ColorScheme::Dark),
            screen.scale().to_bits(),
        );
        let mut resize = self.viewport != Some(signature);
        self.cx.width.set(signature.0);
        self.cx.height.set(signature.1);
        self.viewport = Some(signature);
        let mut changed = false;
        for _ in 0..50 {
            self.cx.drain_jobs()?;
            changed |= self.tree.focus(&self.cx, &mut self.dom);
            if !self.cx.changed.replace(false) && !resize {
                if self.cx.allocated.get() || changed {
                    let mut roots = self.tree.roots();
                    roots.push(self.root);
                    self.cx.collect(roots);
                }
                self.cx.steps.set(0);
                let focus_changed = self.focus_ring.sync(&mut self.dom);
                if event || changed || focus_changed {
                    styles::invalidate_relatives(&mut self.dom, &self.book.sheet);
                    changed |= self.containers.settle(&mut self.dom)?;
                }
                return Ok(changed || focus_changed);
            }
            changed = true;
            self.tree.update(
                &self.cx,
                &mut self.dom,
                self.cx.mounted.get().unwrap_or(self.root),
                &self.book,
            )?;
            if resize {
                styles::attach(&mut self.dom, self.tree.owner(), &self.book.sheet)?;
                resize = false;
            }
            self.containers.settle(&mut self.dom)?;
            self.cx
                .commit(|| self.tree.attach_refs(&self.cx, &mut self.dom))?;
        }
        Err("Too many consecutive state updates while rendering".into())
    }
    fn driver(&mut self) -> EventDriver<'_, Dispatch<'_>> {
        EventDriver::new(
            &mut self.dom,
            Dispatch {
                cx: &self.cx,
                tree: &self.tree,
                error: &mut self.error,
                space_down: &mut self.space_down,
            },
        )
    }
    fn record<T: Default>(&mut self, r: Result<T>) -> T {
        match r {
            Ok(t) => t,
            Err(e) => {
                if self.error.is_none() {
                    eprintln!("Ink UI error: {e}");
                    self.error = Some(e.to_string())
                }
                T::default()
            }
        }
    }
    pub(crate) fn dispatch_dom_event(&mut self, event: DomEvent) {
        self.driver().handle_dom_event(event);
        let r = self.refresh(true);
        self.record(r);
    }
    fn update(&mut self, context: Option<Context<'_>>) -> Result<bool> {
        self.check()?;
        if let Some(start) = self.start {
            self.cx.now.set(start.elapsed().as_millis() as u64)
        }
        let pending = self.dom.has_pending_events();
        if pending {
            self.driver().flush_pending_events()
        }
        let queries_changed = self.containers.settle(&mut self.dom)?;
        self.tree.sync_refs(&self.cx, &self.dom)?;
        self.cx.drain_jobs()?;
        let timer = self.cx.run_timer()?;
        let changed = self.refresh(pending)?;
        if let (Some(start), Some(ctx)) = (self.start, context) {
            let next = self
                .cx
                .next_deadline()
                .and_then(|ms| start.checked_add(Duration::from_millis(ms)));
            self.alarm.schedule(next, ctx.waker())?;
        }
        Ok(pending || timer || changed || queries_changed)
    }
}
impl Document for App {
    fn inner(&self) -> DocGuard<'_> {
        DocGuard::Ref(&self.dom)
    }
    fn inner_mut(&mut self) -> DocGuardMut<'_> {
        DocGuardMut::Ref(&mut self.dom)
    }
    fn handle_ui_event(&mut self, event: UiEvent) {
        if let Some(start) = self.start {
            self.cx.now.set(start.elapsed().as_millis() as u64)
        }
        match &event.data {
            UiEventData::KeyDown(k)
                if !k.modifiers.intersects(
                    keyboard_types::Modifiers::META
                        | keyboard_types::Modifiers::ALT
                        | keyboard_types::Modifiers::CONTROL,
                ) =>
            {
                self.focus_ring.keyboard()
            }
            UiEventData::PointerDown(_) => self.focus_ring.pointer(),
            _ => (),
        }
        self.driver().handle_ui_event(event);
        let r = self.refresh(true);
        self.record(r);
    }
    fn poll(&mut self, context: Option<Context<'_>>) -> bool {
        let r = self.update(context);
        self.record(r)
    }
}
