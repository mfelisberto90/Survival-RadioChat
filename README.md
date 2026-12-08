# Survival RadioChat

**Send text and photos between two phones as sound.** No internet, no cell signal, no server. One phone plays the message through its speaker, the other hears it and shows it on screen. Put a walkie-talkie in between and it travels over the radio. You don't need an account or an app store.

**Open it now:** <https://survival-radiochat.pages.dev>

**No install needed.** Open the link once with internet and the app saves itself on your phone. When the screen says *Saved on this phone*, you can turn off Wi-Fi and mobile data and keep using it from the same link. Adding it to the home screen is optional.

| Main screen | Choose how to send | Chat | Encryption code |
|---|---|---|---|
| ![Main screen with a three-step guide](screenshots/01-main-screen.png) | ![Encrypted or plain text choice](screenshots/03-send-choice.png) | ![Chat screen with a sent message](screenshots/04-chat.png) | ![Key vault](screenshots/02-key-vault.png) |

> **Beta.** It works end to end and we've tested it on real phones, but expect rough edges. The encryption hasn't been independently audited. Found a bug? Please [open an issue](https://github.com/mfelisberto90/Survival-RadioChat/issues).

---

## Send your first message

1. Open the site on both phones.
2. On the phone that receives, tap **Listen** and allow the microphone.
3. On the phone that sends, type a message, or tap **Photo** to pick a picture.
4. Tap **Transmit** and choose **Encrypted** or **Plain text**.
5. Hold the two phones close together. The message appears on the receiving phone after a few seconds.

You'll see these steps on the main screen until your first message arrives.

## Encrypted or plain text

Every time you tap **Transmit**, the app asks how to send.

| Choice | Who can read it | What you need first |
|---|---|---|
| **Encrypted** (recommended) | Phones that hold your code, plus the operator recovery key ([see below](#how-the-encryption-works)) | The same code on both phones, set in **Keys** |
| **Plain text** | Anyone nearby who runs this app | Nothing |

If you pick **Encrypted** and there's no code yet, the app opens **Keys** for you and keeps your message. Set the code, then tap **Transmit** again.

**Sharing a code:** in **Keys**, tap **Generate code** and read it out to the other person (it looks like `SRC-7X2K-R4M9-W8FJ`). They type it in **Keys** and tap **Apply code**. You can also send the code over the air with **Broadcast key offer**.

## Chat screen

Tap **Chat** next to **Transmit** to see the conversation as message bubbles, with your messages on the right and received ones on the left. Each bubble says whether it was sent encrypted or as plain text. You can type and send from the chat screen too.

The history only lives in memory, so closing the app or tapping **Zeroize** wipes it.

## Photos

Tap **Photo** and choose a quality before you pick the picture:

| Quality | Size limit | Good for |
|---|---|---|
| **Extreme** | up to 1 KB | Walkie-talkie links and noisy rooms |
| **Normal** | up to 3.5 KB | Most phone to phone sends |
| **Original** | up to 32 KB | Clean audio paths with **Turbo OFDM** |

After the photo is attached you can switch quality or turn on **B/W** (black and white, smaller file). Each send carries text or one photo, not both. Location data (EXIF) is removed before sending.

## Radio profiles

The main screen has three quick buttons. **Radio** has the full list.

| Profile | Where to find it | When to use it |
|---|---|---|
| **Audible Normal** | Main screen (default) | Phone speaker to phone microphone. Most tolerant of noise. |
| **Audible Fast** | Main screen | Same setup with shorter sends |
| **Turbo OFDM** | Main screen | Photos over a clean audio path or a walkie-talkie |
| **DT Fast**, **DT Fastest** | Radio | Wired K1 cable or VOX radios |
| **Turbo K1** | Radio | Wired K1 cable, fastest option |

The receiving phone decodes every profile at once, so only the sender has to choose.

## Using walkie-talkies

| Device | Role | What to do |
|---|---|---|
| **Phone A** | Sender | Type the message, tap **Transmit**, hold the speaker against the walkie-talkie microphone |
| **Walkie-talkie** | Radio link | Any clear FM channel. Hold the talk button (PTT), or use VOX |
| **Phone B** | Receiver | Tap **Listen**, hold the microphone near the other walkie-talkie speaker |

Phone A turns the message into sound, the walkie-talkie sends it over FM, and Phone B decodes it from the radio speaker. For cable setups and squelch settings, see the [Baofeng UV-5R and BF-888S field guide](docs/RADIO_FIELD_GUIDE.md).

---

## Add it to your home screen (optional)

You don't have to install anything: the link works on its own, online or offline. Adding it to the home screen gives you an icon and a full-screen view.

**iPhone (Safari):** open the site, tap **Share**, then **Add to Home Screen**, then **Add**.

**Android (Chrome):** open the site, tap the **⋮** menu, then **Install app** (or **Add to Home screen**).

**Offline:** the first visit saves the whole app on the phone (about 1.8 MB) and asks the browser to keep it. After that it opens and works in airplane mode, whether you installed it or not. If the status line says *Online only*, the browser can't save it (some private browsing modes): keep the page open while you use it.

## Microphone not working?

The browser asks for the microphone when you tap **Listen**, and only over HTTPS. If a phone never asked, or the status line says "Mic blocked", the site was blocked earlier.

Tap the **?** next to the status line. It shows the current permission, has an **Allow microphone** button to ask again, and lists the steps for Safari, Chrome and Firefox on iPhone and Android. The **?** turns amber when the microphone needs attention.

| Device or browser | How to allow the microphone |
|---|---|
| **Android Chrome** | Tap the icon left of the address, then **Permissions**, **Microphone**, **Allow** |
| **iPhone Safari** | Tap **aA** in the address bar, then **Website Settings**, **Microphone**, **Allow** |
| **Installed app** | Android: Settings, Apps, RadioChat, Permissions, Microphone. iPhone: Settings, Apps, Safari, Microphone |

Then reload and tap **Listen** again. If the microphone is busy, close apps that use it (calls, voice recorders).

---

## How the encryption works

Encrypted messages and photos use a `v1` envelope with two decryption slots:

1. **Peer code** (`SRC-XXXX-XXXX-XXXX`): stretched with 600,000 rounds of PBKDF2-HMAC-SHA-256 and HKDF into a P-256 key. A 2-byte `CODE_TAG` lets a phone skip messages for other codes without guessing.
2. **Operator recovery slot (master escrow):** every encrypted message is also readable by whoever holds `MASTER_UNLOCK_CODE`. Its public half is built into the app with `npm run derive-master-key`.

> **Trust model, stated plainly:** the peer code keeps messages private between the phones that share it. The second slot is a deliberate escrow: the holder of `MASTER_UNLOCK_CODE` can read every encrypted message, including ones between other people. Use the app only if that fits your situation. Plain text messages have no protection at all. See the [security model](docs/SECURITY_MODEL.md).

```mermaid
flowchart LR
  subgraph TX["Sending phone"]
    IMG["Photo"] -->|"Resize, strip EXIF"| ENV["Message envelope"]
    TXT["Text"] --> ENV
    ENV -->|"Encrypted: P-256 + AES-256-GCM"| BLOB["Payload"]
    ENV -->|"Plain text: SP marker"| BLOB
    BLOB -->|"Chunks + CRC-6 + optional Reed-Solomon"| AUD["Sound out of the speaker"]
  end

  AUD -->|"Air, or walkie-talkie over FM"| MIC["Microphone"]

  subgraph RX["Receiving phone"]
    MIC --> DEC["OFDM and FSK decoders run together"]
    DEC -->|"Missing chunks"| NACK["Asks for a resend"]
    DEC --> OPEN["Plain text shown, or decrypted with the code"]
  end
```

## Speed

| Payload | Size sent | Audible Normal | DT Fast | Turbo OFDM | Turbo K1 |
|---|---|---|---|---|---|
| Short text (64 B) | 132 B | 31.5 s | 26.2 s | 3.4 s | 1.8 s |
| Photo, 1,500 B | 1,570 B | 405.9 s | 337.7 s | 10.8 s | 5.6 s |
| Photo, 2,500 B | 2,570 B | 665.9 s | 558.1 s | 16.0 s | 5.6 s |
| Photo, 9,500 B | 9,570 B | 2,474.7 s | 2,077.9 s | 55.5 s | 16.0 s |

These timings come from single runs on specific hardware. A reproduction script is not published yet. Use **Turbo OFDM** or **Turbo K1** for photos: the audible profiles take minutes.

---

## Run it locally

```bash
npm install
npm run derive-master-key
npm run build
npm run preview
```

Keep `.env` out of Git. `MASTER_UNLOCK_CODE` stays offline; only `VITE_MASTER_PUBLIC_KEY` goes into the build.

Checks:

```bash
npm run typecheck
npm run security-lint
npm test
npx playwright test
```

To rebuild the `ROBUSTO` OFDM WebAssembly modules from the upstream `0BSD` C++ sources (runs in Docker, checks pinned SHA-256 digests):

```bash
./scripts/build-robusto-wasm.sh
```

## Documentation

- [Binary protocol](docs/BINARY_PROTOCOL.md): frame layout, `ROBUSTO` framing, CRC-6, `CTRL_KEYX`, plain text marker
- [Security model](docs/SECURITY_MODEL.md): dual-slot encryption, WASM pinning, CSP
- [Radio field guide](docs/RADIO_FIELD_GUIDE.md): K1 cable wiring, VOX and squelch
- [Third-party notices](THIRD_PARTY_NOTICES.md): `0BSD` licences for `aicodix/modem`, `aicodix/dsp`, `aicodix/code`

## Feedback and licence

Bug reports and ideas are welcome in [GitHub issues](https://github.com/mfelisberto90/Survival-RadioChat/issues). Please include the phone, browser, radio profile and the steps that led to the problem.

Released under the [MIT License](LICENSE). Third-party parts keep their own licences.

## Disclaimer

This project is for education and research into acoustic data links. It is beta software, provided "as is" without warranty of any kind, as the [MIT License](LICENSE) states.

- **Not a life-safety tool.** Do not rely on it as your only way to call for help. In an emergency, contact the local emergency services by any means you have.
- **Radio rules are your responsibility.** Sending data over walkie-talkies or other radios may be restricted where you live. Some licences, such as amateur radio licences in many countries, forbid encrypted messages. Check the rules of your local regulator (in the UK, Ofcom) before you transmit, and use **Plain text** where encryption is not allowed.
- **Lawful use only.** You are responsible for how you use this software and for what you send with it. The authors and contributors do not support misuse and accept no liability for any damage, loss or legal consequence that comes from using it.
- **No security guarantee.** The encryption has not had an independent audit. Do not use it to protect information whose exposure could put anyone at risk.
