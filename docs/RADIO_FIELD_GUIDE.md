# Baofeng UV-5R and BF-888S field guide

Analog handheld FM radios aren't clean soundcards. They clip audio outside `300-3,000 Hz`, boost highs with `+6 dB/octave` pre-emphasis, chop the first milliseconds when squelch or battery-save wakes up, and cut you off if you hold PTT past the Time-Out Timer. Tune your radio menu once and you'll save yourself a pile of failed transfers.

## Transceiver menu checklist

| Menu item | Recommended value | Why it matters |
| :--- | :--- | :--- |
| `SQL` (Squelch) | `1` (or `0` on K1 cable) | Stops squelch from chopping low-level start markers or COFDM sync pilots |
| `VOX` | `3` to `5` | Lets our `800-2,600 Hz` Schroeder wake burst (`1,000 Hz` emphasized) trigger PTT cleanly when you don't have a hardware PTT line |
| `SAVE` | `OFF` (UV-5R) | Kills `1:4` battery-saver sleep slots that swallow initial preamble tones |
| `WN` (Bandwidth) | `WIDE` (`25 kHz`) | Keeps the full `300-3,000 Hz` passband open (`ROBUSTO` tones span `300-2,692.5 Hz`) |
| `TOT` | `60 s` or higher | Sits safely above our `45 s` automatic scheduler cooldown pause |
| `ROGER` | `OFF` | Prevents end-of-TX beeps from stomping on your final chunk |
| `BEEP` | `OFF` | Stops keypad tones from leaking onto the mic path |
| `TDR` (Dual Watch) | `OFF` | Keeps your handset from jumping frequencies mid-photo |

If you're using a Baofeng BF-888S whose `1:4` battery-save sleep mode stays stuck on, open **Radio settings** in our app and turn **BF-888S SAVE pilot: 1,150 ms** on. That holds the `800-2,600 Hz` Schroeder wake burst past a full sleep window before chunk 0 begins. It's a lifesaver on older channelized radios.

## Picking Turbo OFDM, Turbo K1, or ggwave

We keep both engines ready on RX (`ROBUSTO` behind an `80-3,200 Hz` filter and `ggwave` behind a `650-2,900 Hz` filter), so your receiver auto-decodes whatever shows up without manual mode switches. Pick your TX mode based on the link you've got:

1. **Turbo OFDM (`QPSK`, `1,011 B` chunks)**: Use this as your default for photos up to `10 KB` (`High-Res`) over handheld FM VOX or acoustic speaker-to-mic hops. A `2,500 B` Detail photo finishes in `16.0 s`, and a `9,500 B` High-Res photo wraps up in `55.5 s`.
2. **Turbo K1 (`QAM16`, `3,571 B` chunks)**: Open **Radio settings** and pick `Turbo K1` when both ends are wired with K1 cables or sitting on a quiet simplex channel. That same `9,500 B` High-Res photo drops to `16.0 s`.
3. **Audible Normal / DT Fast (`ggwave` DSS, `135 B` chunks)**: Drop back to FSK when severe multipath or fading breaks multi-carrier sync, or when you're talking to older receivers.

## K1 TRRS cable levels and VU calibration

Baofeng K1 jacks expect tiny electret mic levels (`~15-30 mVrms`) on the `2.5 mm` TX ring. If you drive full phone headphone output straight into that pin, you'll slam the FM limiter and smear tones across neighboring bins so the receiver loses sync. Here's how we dial it in on the bench:

1. Wire your TRRS breakout or K1 cable between your phone and handset (`3.5 mm` phone speaker output into the radio's `2.5 mm` mic pin; radio `3.5 mm` ear output into your phone mic). Keep the cable short.
2. Open **Radio settings** and pick **K1 cable attenuated (-13 dB / 0.22)** for resistor-padded cables or **Direct unattenuated cable (-28 dB / 0.04)** for straight line-to-mic wires so you don't overdrive the radio's ~15 mVrms mic preamp.
3. Flip **Pre-emphasis -3.5 dB @ 1.6 kHz** on if you see the far receiver's spectrum bars dropping off sharply above `2 kHz`.
4. Hit **3s VOX Calibration Tone** and watch the live **VU spectrum canvas** while you test. Aim for `-20 dBFS` to `-6 dBFS` average RX level. Whenever **FM CLIP > -2 dBFS** flashes red, turn your handset volume knob down right away.

## Half-duplex turnaround and offline .wav checks

Analog handhelds need time to drop VOX hang time and settle their PLL after a burst ends. When your device receives `KEYX_INIT` or `CTRL_NACK` over live audio, it waits `1.6-2.5 s` before transmitting its automatic reply, and it mutes RX for `350 ms` after TX finishes so speaker reverb doesn't loop back into the decoder. You can also tap **Save .wav** on any sent card to export a 16-bit mono `.wav` recording (for `ggwave`, `Turbo OFDM`, or `Turbo K1`), or open **Radio settings** and tap **Import .wav** to test decoding offline without a live microphone.

## Recovering dropped photo chunks

Static bursts happen on VHF and UHF. You don't have to resend an entire photo just because chunk 7 got stepped on.

1. While chunks stream in, your receiver shows a live progress bar and a green/dark chunk bitmap so you can see exactly which slices landed.
2. When FEC parity (`plus1`, `plus2`, or `pct25`) isn't enough to recover all missing slices, tap **Request missing** on that incomplete card once the sender drops PTT. We'll transmit one `CTRL_NACK` burst listing the missing indices.
3. The sender's app catches `CTRL_NACK` and automatically retransmits just those missing slices through the anti-TOT queue. You save airtime.
