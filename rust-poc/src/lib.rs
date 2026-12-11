//! Library target for the PoC: the parsers, the projection, the renderer.
//!
//! `main.rs` is a thin shell over this. Splitting it out is not ceremony — it
//! is what lets the incremental parser, the turn projection, and the Orca
//! roster contract be tested headlessly, which is the only way a viewer this
//! stateful stays correct.

pub mod orca;
pub mod session;
pub mod ui;
