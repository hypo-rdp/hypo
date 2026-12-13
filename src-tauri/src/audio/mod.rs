pub mod ducking;
pub mod wasapi_loopback;

pub use ducking::AudioDuckingState;
pub use wasapi_loopback::{list_audio_sessions, AudioSessionInfo, WasapiLoopbackState};
