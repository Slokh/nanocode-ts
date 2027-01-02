#[cfg(all(target_family = "wasm", feature = "board", not(feature = "agents")))]
mod board_wasm;
#[cfg(all(target_family = "wasm", feature = "payments", not(feature = "agents")))]
mod payments_wasm;
#[cfg(all(
    target_family = "wasm",
    feature = "plans",
    not(feature = "payments"),
    not(feature = "agents")
))]
mod plans_wasm;
#[cfg(all(
    target_family = "wasm",
    any(feature = "payments", feature = "plans"),
    not(feature = "agents")
))]
mod service_wasm;
#[cfg(all(target_family = "wasm", feature = "agents"))]
mod resume;
#[cfg(all(
    target_family = "wasm",
    feature = "resume-only",
    not(feature = "agents")
))]
mod resume_only;
#[cfg(all(target_family = "wasm", feature = "agents"))]
#[cfg_attr(
    not(feature = "full"),
    expect(
        dead_code,
        reason = "a Claude gate log module parses every configuration field and reads only its own"
    )
)]
mod wasm;
