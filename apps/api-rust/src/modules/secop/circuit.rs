use std::time::{Duration, Instant};

use serde::Serialize;

const THRESHOLD: u64 = 3;
const RECOVERY: Duration = Duration::from_secs(45);
pub(super) const CALL_TIMEOUT_MILLIS: i64 = 4500;

#[derive(Default)]
enum State {
    #[default]
    Closed,
    Open(Instant),
    Probing(Instant),
}

#[derive(Default)]
pub(super) struct Circuit {
    state: State,
    failure_count: u64,
    tripped_count: u64,
    last_failure: Option<Instant>,
    generation: u64,
}

pub(super) struct Attempt(u64);

pub(super) enum Outcome {
    Live,
    Empty,
    Failed,
}

#[derive(Serialize)]
pub(crate) struct CircuitTelemetry {
    name: &'static str,
    state: &'static str,
    is_operational: bool,
    failure_count: u64,
    failure_threshold: u64,
    tripped_count: u64,
    call_timeout_seconds: f64,
    recovery_timeout_seconds: f64,
    seconds_until_probe: f64,
    last_failure_seconds_ago: Option<f64>,
    mode: &'static str,
}

impl Circuit {
    pub(super) fn begin(&mut self, now: Instant) -> Option<Attempt> {
        match self.state {
            State::Closed => {}
            // A canceled probe must not leave the circuit locked in Probing.
            State::Open(since) | State::Probing(since) if now.saturating_duration_since(since) >= RECOVERY => {
                self.state = State::Probing(now);
                self.generation += 1;
            }
            _ => return None,
        }
        Some(Attempt(self.generation))
    }

    pub(super) fn finish(&mut self, attempt: Attempt, outcome: Outcome, now: Instant) {
        // Requests started before a trip, probe replacement or manual reset belong to the old state.
        if attempt.0 != self.generation {
            return;
        }
        match (&self.state, outcome) {
            (State::Closed | State::Probing(_), Outcome::Live) => self.close(),
            (State::Closed, Outcome::Failed) | (State::Probing(_), Outcome::Failed | Outcome::Empty) => {
                self.failure_count += 1;
                self.last_failure = Some(now);
                if self.failure_count >= THRESHOLD || matches!(self.state, State::Probing(_)) {
                    self.state = State::Open(now);
                    self.tripped_count += 1;
                    self.generation += 1;
                }
            }
            _ => {},
        }
    }

    pub(super) fn reset(&mut self) {
        self.close();
        self.last_failure = None;
        self.generation += 1;
    }

    pub(super) fn telemetry(&self, now: Instant) -> CircuitTelemetry {
        let (state, remaining) = match self.state {
            State::Closed => ("CLOSED", Duration::ZERO),
            State::Open(since) => ("OPEN", RECOVERY.saturating_sub(now.saturating_duration_since(since))),
            State::Probing(_) => ("HALF_OPEN", Duration::ZERO),
        };
        let is_operational = matches!(self.state, State::Closed);
        CircuitTelemetry {
            name: "SECOP_SODA_Client",
            state,
            is_operational,
            failure_count: self.failure_count,
            failure_threshold: THRESHOLD,
            tripped_count: self.tripped_count,
            call_timeout_seconds: CALL_TIMEOUT_MILLIS as f64 / 1000.0,
            recovery_timeout_seconds: RECOVERY.as_secs_f64(),
            seconds_until_probe: round_seconds(remaining),
            last_failure_seconds_ago: self.last_failure.map(|last| round_seconds(now.saturating_duration_since(last))),
            mode: if is_operational { "Live Government API" } else { "High Availability Fallback" },
        }
    }

    fn close(&mut self) {
        self.state = State::Closed;
        self.failure_count = 0;
    }
}

fn round_seconds(duration: Duration) -> f64 {
    (duration.as_secs_f64() * 10.0).round_ties_even() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_after_three_failures_and_allows_one_probe() {
        let now = Instant::now();
        let mut circuit = Circuit::default();
        let stale = circuit.begin(now).unwrap();
        for _ in 0..THRESHOLD {
            let attempt = circuit.begin(now).unwrap();
            circuit.finish(attempt, Outcome::Failed, now);
        }
        circuit.finish(stale, Outcome::Live, now);
        assert!(circuit.begin(now).is_none());
        let open = circuit.telemetry(now + Duration::from_millis(1250));
        assert_eq!((open.state, open.failure_count, open.tripped_count), ("OPEN", 3, 1));
        assert!(!open.is_operational);
        assert_eq!((open.seconds_until_probe, open.last_failure_seconds_ago), (43.8, Some(1.2)));
        let after_recovery = now + RECOVERY;
        let probe = circuit.begin(after_recovery).unwrap();
        assert!(circuit.begin(after_recovery).is_none());
        assert_eq!(circuit.telemetry(after_recovery).state, "HALF_OPEN");
        circuit.finish(probe, Outcome::Empty, after_recovery);
        assert!(circuit.begin(after_recovery).is_none());
        assert_eq!(circuit.telemetry(after_recovery).tripped_count, 2);
        let next_recovery = after_recovery + RECOVERY;
        let probe = circuit.begin(next_recovery).unwrap();
        circuit.finish(probe, Outcome::Live, next_recovery);
        let closed = circuit.telemetry(next_recovery);
        assert_eq!((closed.state, closed.failure_count, closed.tripped_count), ("CLOSED", 0, 2));
        assert_eq!(closed.last_failure_seconds_ago, Some(45.0));
        assert!(circuit.begin(next_recovery).is_some());
    }

    #[test]
    fn reset_preserves_trips_and_discards_old_attempts() {
        let now = Instant::now();
        let mut circuit = Circuit::default();
        let stale = circuit.begin(now).unwrap();
        for _ in 0..THRESHOLD {
            let attempt = circuit.begin(now).unwrap();
            circuit.finish(attempt, Outcome::Failed, now);
        }
        let probe_time = now + RECOVERY;
        let stale_probe = circuit.begin(probe_time).unwrap();
        circuit.reset();
        circuit.finish(stale, Outcome::Failed, probe_time);
        circuit.finish(stale_probe, Outcome::Failed, probe_time);
        let telemetry = circuit.telemetry(probe_time);
        assert_eq!((telemetry.state, telemetry.failure_count, telemetry.tripped_count), ("CLOSED", 0, 1));
        assert_eq!(telemetry.last_failure_seconds_ago, None);

        let fresh = circuit.begin(probe_time).unwrap();
        circuit.finish(fresh, Outcome::Failed, probe_time);
        assert_eq!(circuit.telemetry(probe_time).failure_count, 1);
    }
}
