//! A desktop view needs at most one wake-up, even if its components
//! replace or cancel thousands of timers. Headless views use no threads.
use std::{
    sync::mpsc::{self, RecvTimeoutError, Sender},
    task::Waker,
    time::{Duration, Instant},
};

type Request = Option<(Instant, Waker)>;

#[derive(Default)]
pub(crate) struct Alarm {
    tx: Option<Sender<Request>>,
    armed: Request,
}

impl Alarm {
    pub(crate) fn schedule(
        &mut self,
        deadline: Option<Instant>,
        waker: &Waker,
    ) -> crate::Result<()> {
        let Some(when) = deadline else {
            if self.armed.take().is_some()
                && let Some(tx) = &self.tx
            {
                tx.send(None)?;
            }
            return Ok(());
        };
        if when <= Instant::now() {
            self.schedule(None, waker)?;
            waker.wake_by_ref();
            return Ok(());
        }
        if let Some((last, old)) = &self.armed
            && *last == when
            && old.will_wake(waker)
        {
            return Ok(());
        }
        if self.tx.is_none() {
            let (tx, rx) = mpsc::channel::<Request>();
            std::thread::Builder::new()
                .name("ink-window-timer".into())
                .spawn(move || {
                    let mut pending: Request = None;
                    loop {
                        let timeout = pending
                            .as_ref()
                            .map(|(end, _)| end.saturating_duration_since(Instant::now()));
                        let next = match timeout {
                            None => match rx.recv() {
                                Ok(req) => req,
                                Err(_) => break,
                            },
                            Some(delay) => {
                                match rx.recv_timeout(delay.min(Duration::from_secs(86400))) {
                                    Ok(req) => req,
                                    Err(RecvTimeoutError::Disconnected) => break,
                                    Err(RecvTimeoutError::Timeout) => {
                                        if let Some((end, waker)) = &pending
                                            && *end <= Instant::now()
                                        {
                                            waker.wake_by_ref();
                                            pending = None;
                                        }
                                        continue;
                                    }
                                }
                            }
                        };
                        pending = next;
                    }
                })?;
            self.tx = Some(tx);
        }
        let req = Some((when, waker.clone()));
        if let Some(tx) = &self.tx {
            tx.send(req.clone())?
        }
        self.armed = req;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::task::Wake;
    struct Signal(Sender<()>);
    impl Wake for Signal {
        fn wake(self: Arc<Self>) {
            let _ = self.0.send(());
        }
    }

    #[test]
    fn replacement_cancellation_and_drop() {
        let (tx, rx) = mpsc::channel();
        let waker = Waker::from(Arc::new(Signal(tx)));
        let mut alarm = Alarm::default();
        for n in 0..100 {
            alarm
                .schedule(Some(Instant::now() + Duration::from_secs(100 + n)), &waker)
                .unwrap();
        }
        alarm.schedule(None, &waker).unwrap();
        assert!(rx.try_recv().is_err());
        alarm
            .schedule(Some(Instant::now() + Duration::from_millis(10)), &waker)
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(3)), Ok(()));
        alarm.schedule(None, &waker).unwrap();
        drop(alarm);
        drop(waker);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(3)),
            Err(RecvTimeoutError::Disconnected)
        );
    }
}
