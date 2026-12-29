//! A source project may export a component or render into a single root.
//! The container is the actual element the host creates around the view.
//! No browser document, module loader or script runs here.
use crate::{Cx, Result, V, arg};

impl Cx {
    pub fn container(&self, id: &'static str) -> Result<V> {
        if id.is_empty() {
            return Err("Root element id must not be empty".into());
        }
        if let Some(old) = self.mount_id.get()
            && old != id
        {
            return Err("One native view cannot mount multiple document roots".into());
        }
        self.mount_id.set(Some(id));
        Ok(self.object(&[("id", V::Lit(id))]))
    }
    fn validate_container(&self, v: V) -> Result<()> {
        if self
            .mount_id
            .get()
            .is_none_or(|id| self.get(v, "id").ok() != Some(V::Lit(id)))
        {
            return Err("Mount a native view into a document element with a static id".into());
        }
        Ok(())
    }
    fn set_mount(&self, view: V) -> Result<V> {
        self.mounted.set(Some(view));
        self.changed.set(true);
        Ok(V::Undefined)
    }
    pub fn require_mount(&self) -> Result<V> {
        if self.mounted.get().is_none() {
            return Err("The entry did not render a root component".into());
        }
        // The mounted element belongs to the view, not to this initial
        // call. Unmounting and rendering again must release the old tree.
        Ok(V::Undefined)
    }
    pub fn create_root(&self) -> V {
        self.function(
            "createRoot",
            |cx, _, _, args| {
                cx.validate_container(arg(args, 0))?;
                if !arg(args, 1).nullish() {
                    return Err("Native createRoot does not take renderer options".into());
                }
                let active = cx.binding();
                cx.write(active, V::Bool(true));
                let render = cx.function(
                    "render",
                    |cx, env, _, args| {
                        if !cx.truth(cx.read(env[0])) {
                            return Err("Cannot render into an unmounted root".into());
                        }
                        cx.set_mount(arg(args, 0))
                    },
                    &[active],
                );
                let unmount = cx.function(
                    "unmount",
                    |cx, env, _, _| {
                        cx.write(env[0], V::Bool(false));
                        cx.set_mount(V::Null)
                    },
                    &[active],
                );
                Ok(cx.object(&[("render", render), ("unmount", unmount)]))
            },
            &[],
        )
    }
    pub fn render_into(&self) -> V {
        self.function(
            "render",
            |cx, _, _, args| {
                cx.validate_container(arg(args, 1))?;
                cx.set_mount(arg(args, 0))
            },
            &[],
        )
    }
}
