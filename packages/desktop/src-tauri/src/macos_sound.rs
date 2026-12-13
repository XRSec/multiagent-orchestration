// Purpose: Pure Rust PCM WAV synthesizer and macOS NSSound player for event-differentiated chimes.
// Context: Generates crisp, non-harsh in-memory WAV chimes for done, confirm, and error notifications.
// Exports: NotificationTone, synthesize_tone_wav, play_tone_by_name.
// Prerequisites: macOS objc2-app-kit (NSSound) and objc2-foundation (NSData); no-op stub on non-macOS.

use std::f64::consts::PI;

pub const SAMPLE_RATE: u32 = 44_100;
const PLAYBACK_VOLUME: f32 = 0.48;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotificationTone {
    Done,
    Confirm,
    Error,
}

impl NotificationTone {
    pub fn from_name(name: &str) -> Option<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "done" | "partner_reply" | "routine" | "system" => Some(Self::Done),
            "confirm" | "permission_request" => Some(Self::Confirm),
            "error" | "turn_error" => Some(Self::Error),
            _ => None,
        }
    }
}

#[derive(Clone, Copy)]
struct ToneNote {
    start_ms: f64,
    duration_ms: f64,
    freq_hz: f64,
    harmonic_mult: f64,
    harmonic_gain: f64,
    decay_rate: f64,
    gain: f64,
}

const fn note(
    start_ms: f64,
    duration_ms: f64,
    freq_hz: f64,
    harmonic_mult: f64,
    harmonic_gain: f64,
    decay_rate: f64,
    gain: f64,
) -> ToneNote {
    ToneNote { start_ms, duration_ms, freq_hz, harmonic_mult, harmonic_gain, decay_rate, gain }
}

fn tone_spec(tone: NotificationTone) -> (f64, [ToneNote; 2]) {
    match tone {
        NotificationTone::Done => (
            240.0,
            [
                note(0.0, 105.0, 659.25, 2.0, 0.18, 18.0, 0.55),   // E5
                note(90.0, 150.0, 987.77, 2.0, 0.16, 15.0, 0.62),  // B5
            ],
        ),
        NotificationTone::Confirm => (
            280.0,
            [
                note(0.0, 115.0, 783.99, 3.0, 0.14, 16.0, 0.55),   // G5
                note(120.0, 160.0, 1046.50, 3.0, 0.14, 14.0, 0.62), // C6
            ],
        ),
        NotificationTone::Error => (
            300.0,
            [
                note(0.0, 135.0, 329.63, 2.0, 0.22, 14.0, 0.60),   // E4
                note(130.0, 170.0, 261.63, 2.0, 0.20, 12.0, 0.58), // C4
            ],
        ),
    }
}

fn render_notes_pcm(total_ms: f64, notes: &[ToneNote]) -> Vec<i16> {
    let total_samples = ((total_ms / 1000.0) * f64::from(SAMPLE_RATE)).round() as usize;
    let mut samples = Vec::with_capacity(total_samples);
    for idx in 0..total_samples {
        let t_ms = (idx as f64 / f64::from(SAMPLE_RATE)) * 1000.0;
        let mut acc = 0.0_f64;
        for note in notes {
            let local_ms = t_ms - note.start_ms;
            if local_ms >= 0.0 && local_ms <= note.duration_ms {
                let local_s = local_ms / 1000.0;
                let attack = (local_ms / 4.0).min(1.0);
                let tail = ((note.duration_ms - local_ms) / 12.0).clamp(0.0, 1.0);
                let env = attack * tail * (-note.decay_rate * local_s).exp();
                let fundamental = (2.0 * PI * note.freq_hz * local_s).sin();
                let harmonic = (2.0 * PI * note.freq_hz * note.harmonic_mult * local_s).sin();
                acc += note.gain * env * (fundamental + note.harmonic_gain * harmonic);
            }
        }
        let clamped = acc.clamp(-0.95, 0.95);
        samples.push((clamped * f64::from(i16::MAX)).round() as i16);
    }
    samples
}

fn encode_wav_mono_16(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let riff_size = 36_u32.saturating_add(data_bytes);
    let byte_rate = sample_rate * 2;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&riff_size.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16_u32.to_le_bytes()); // PCM subchunk size
    wav.extend_from_slice(&1_u16.to_le_bytes()); // Linear PCM
    wav.extend_from_slice(&1_u16.to_le_bytes()); // Mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&byte_rate.to_le_bytes());
    wav.extend_from_slice(&2_u16.to_le_bytes()); // Block align
    wav.extend_from_slice(&16_u16.to_le_bytes()); // Bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    for &sample in samples {
        wav.extend_from_slice(&sample.to_le_bytes());
    }
    wav
}

pub fn synthesize_tone_wav(tone: NotificationTone) -> Vec<u8> {
    let (total_ms, notes) = tone_spec(tone);
    let pcm = render_notes_pcm(total_ms, &notes);
    encode_wav_mono_16(&pcm, SAMPLE_RATE)
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{synthesize_tone_wav, NotificationTone, PLAYBACK_VOLUME};
    use objc2::rc::Retained;
    use objc2::AnyThread;
    use objc2_app_kit::NSSound;
    use objc2_foundation::NSData;
    use std::sync::Mutex;

    struct SendableSound(Retained<NSSound>);

    // SAFETY: Retained<NSSound> is synchronized by ACTIVE_SOUND mutex and replaced cleanly on next playback.
    unsafe impl Send for SendableSound {}
    unsafe impl Sync for SendableSound {}

    static ACTIVE_SOUND: Mutex<Option<SendableSound>> = Mutex::new(None);

    pub fn play_tone(tone: NotificationTone) -> bool {
        let wav = synthesize_tone_wav(tone);
        let data = NSData::with_bytes(&wav);
        let Some(sound) = NSSound::initWithData(NSSound::alloc(), &data) else {
            return false;
        };
        sound.setVolume(PLAYBACK_VOLUME);
        if let Ok(mut guard) = ACTIVE_SOUND.lock() {
            if let Some(prev) = guard.take() {
                prev.0.stop();
            }
            let started = sound.play();
            *guard = Some(SendableSound(sound));
            return started;
        }
        sound.play()
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::NotificationTone;

    pub fn play_tone(_tone: NotificationTone) -> bool {
        false
    }
}

pub fn play_tone_by_name(name: &str) -> bool {
    let Some(tone) = NotificationTone::from_name(name) else {
        return false;
    };
    imp::play_tone(tone)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tone_name_mapping_covers_all_supported_aliases_and_rejects_unknown() {
        assert_eq!(NotificationTone::from_name("done"), Some(NotificationTone::Done));
        assert_eq!(NotificationTone::from_name("partner_reply"), Some(NotificationTone::Done));
        assert_eq!(NotificationTone::from_name("routine"), Some(NotificationTone::Done));
        assert_eq!(NotificationTone::from_name("system"), Some(NotificationTone::Done));
        assert_eq!(NotificationTone::from_name("confirm"), Some(NotificationTone::Confirm));
        assert_eq!(NotificationTone::from_name("permission_request"), Some(NotificationTone::Confirm));
        assert_eq!(NotificationTone::from_name("error"), Some(NotificationTone::Error));
        assert_eq!(NotificationTone::from_name("turn_error"), Some(NotificationTone::Error));
        assert_eq!(NotificationTone::from_name("unknown_tone"), None);
        assert!(!play_tone_by_name("invalid_tone"));
    }

    #[test]
    fn synthesized_wav_headers_and_pcm_samples_are_valid_without_clipping() {
        for (tone, expected_ms) in [
            (NotificationTone::Done, 240_usize),
            (NotificationTone::Confirm, 280_usize),
            (NotificationTone::Error, 300_usize),
        ] {
            let wav = synthesize_tone_wav(tone);
            let expected_samples = (SAMPLE_RATE as usize * expected_ms) / 1000;
            let expected_data_bytes = expected_samples * 2;
            assert_eq!(wav.len(), 44 + expected_data_bytes);
            assert_eq!(&wav[0..4], b"RIFF");
            assert_eq!(&wav[8..12], b"WAVE");
            assert_eq!(&wav[12..16], b"fmt ");
            assert_eq!(u16::from_le_bytes([wav[20], wav[21]]), 1);
            assert_eq!(u16::from_le_bytes([wav[22], wav[23]]), 1);
            assert_eq!(u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]), SAMPLE_RATE);
            assert_eq!(u16::from_le_bytes([wav[34], wav[35]]), 16);
            assert_eq!(&wav[36..40], b"data");
            assert_eq!(
                u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]) as usize,
                expected_data_bytes
            );

            let max_abs = wav[44..]
                .chunks_exact(2)
                .map(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs())
                .max()
                .unwrap_or(0);
            assert!(max_abs > 1_000, "tone should have audible waveform energy");
            assert!(max_abs <= i16::MAX as u16);
        }
    }
}
