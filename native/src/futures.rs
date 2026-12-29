//! An async source function is emitted as a Rust async block. Its first
//! poll is synchronous. The only suspension point in generated code is
//! Cx::suspend, which queues the next poll as a promise reaction.
//!
//! The garbage collector cannot walk rustc's private future state machine.
//! Record handles observed during a poll in the heap frame and narrow that
//! set at compiled statement boundaries. Keeping the frame on its incoming
//! promise reaction (instead of on a global task list) lets unreachable
//! pending promises and their continuations be collected together.
use crate::{Cx, Result, V, arg, value::Data};
use std::{
    cell::{Cell, RefCell},
    future::{Future, poll_fn},
    pin::Pin,
    rc::Rc,
    task::{Context, Poll, Waker},
};

type FutureBody = Pin<Box<dyn Future<Output = Result<V>>>>;
type Handles = Rc<RefCell<Vec<V>>>;

pub(crate) struct Frame {
    body: RefCell<Option<FutureBody>>,
    handles: Handles,
    output: V,
    resume: Cell<Option<(bool, V)>>,
}
impl Frame {
    pub(crate) fn roots(&self, roots: &mut Vec<V>) {
        roots.push(self.output);
        roots.extend_from_slice(&self.handles.borrow());
    }
}

pub struct Mark(Handles, usize);
impl Drop for Mark {
    fn drop(&mut self) {
        self.0.borrow_mut().truncate(self.1)
    }
}

#[derive(Default)]
pub(crate) struct Running(RefCell<Option<(V, Rc<Frame>)>>);
impl Running {
    pub(crate) fn is_active(&self) -> bool {
        self.0.borrow().is_some()
    }
}
impl Cx {
    pub fn retain_local(&self, value: V) -> V {
        if let V::Id(_) = value
            && let Some((_, frame)) = &*self.running.0.borrow()
        {
            frame.handles.borrow_mut().push(value);
        }
        value
    }
    pub fn scope_mark(&self) -> Mark {
        let current = self.running.0.borrow();
        let handles = &current.as_ref().expect("inside async block").1.handles;
        Mark(handles.clone(), handles.borrow().len())
    }
    // A return or throw held by a try expression can outlive the scope
    // that produced it, if an async finally block suspends execution.
    pub fn retain_completion(&self, result: &Result<(u32, V)>) {
        match result {
            Ok((_, v)) => {
                self.retain_local(*v);
            }
            Err(e) => self.retain_raised(e.as_ref()),
        }
    }
    pub fn start_async<F>(
        &self,
        captured: &[V],
        this_arg: V,
        args: &[V],
        make: impl FnOnce(Rc<Cx>, Vec<V>, Vec<V>) -> F,
    ) -> Result<V>
    where
        F: Future<Output = Result<V>> + 'static,
    {
        let owner = self
            .owner
            .upgrade()
            .ok_or("An async entry needs a live view")?;
        let output = self.pending();
        let mut handles = Vec::with_capacity(captured.len() + args.len() + 1);
        handles.extend_from_slice(captured);
        handles.extend_from_slice(args);
        handles.push(this_arg);
        let body = Box::pin(make(owner, captured.to_vec(), args.to_vec()));
        let frame = self.alloc(Data::Frame(Rc::new(Frame {
            body: RefCell::new(Some(body)),
            handles: Rc::new(RefCell::new(handles)),
            output,
            resume: Cell::new(None),
        })));
        self.poll_frame(frame, None)?;
        Ok(output)
    }
    fn poll_frame(&self, id: V, settlement: Option<(bool, V)>) -> Result<V> {
        let Some(Data::Frame(frame)) = self.data(id) else {
            unreachable!()
        };
        let mut body = frame
            .body
            .borrow_mut()
            .take()
            .ok_or("Repeated async continuation")?;
        frame.resume.set(settlement);
        let previous = self.running.0.replace(Some((id, frame.clone())));
        let result = body.as_mut().poll(&mut Context::from_waker(Waker::noop()));
        self.running.0.replace(previous);
        match result {
            Poll::Pending => {
                *frame.body.borrow_mut() = Some(body);
            }
            Poll::Ready(r) => {
                self.complete(frame.output, r)?;
            }
        }
        Ok(V::Undefined)
    }
    pub async fn suspend(&self, value: V) -> Result<V> {
        let promise = self.resolved(value)?;
        let id = self
            .running
            .0
            .borrow()
            .as_ref()
            .ok_or("await outside async function")?
            .0;
        let pair = [false, true].map(|rejected| {
            self.function(
                "await",
                |cx, env, _, args| cx.poll_frame(env[0], Some((cx.truth(env[1]), arg(args, 0)))),
                &[id, V::Bool(rejected)],
            )
        });
        self.react_to(promise, pair)?;
        // Even an already fulfilled value resumes only after its queued
        // reaction. Never keep an Rc to this frame inside its own future.
        poll_fn(|_| {
            let ready = self
                .running
                .0
                .borrow()
                .as_ref()
                .expect("poll")
                .1
                .resume
                .take();
            match ready {
                Some((false, v)) => Poll::Ready(Ok(self.retain_local(v))),
                Some((true, v)) => Poll::Ready(Err(self.raise(self.retain_local(v)))),
                None => Poll::Pending,
            }
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::value::Session;

    #[test]
    fn pending_await_is_owned_by_its_reaction_and_tears_down_with_the_document() {
        let cx = Session::default();
        let owner = cx.owner.clone();
        let task = || {
            let promise = cx.pending();
            cx.start_async(&[], V::Undefined, &[promise], |cx, _, args| async move {
                cx.suspend(args[0]).await
            })
            .unwrap();
            // With this promise's resolver lost, neither an application
            // reference to the result nor a global queue should pin the frame.
            promise
        };
        let baseline = owner.strong_count();
        for _ in 0..100 {
            let _ = task();
            assert_eq!(owner.strong_count(), baseline + 1);
            cx.collect(vec![]);
            assert_eq!(owner.strong_count(), baseline);
        }
        let input = task();
        cx.collect(vec![input]);
        assert_eq!(owner.strong_count(), baseline + 1);
        drop(cx);
        assert!(owner.upgrade().is_none());
    }
}
