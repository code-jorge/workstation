# Known limitations

- **Google sign-in** depends on Google accepting the embedded Chromium. Workstation presents a
  genuine-looking Chrome identity (see [ARCHITECTURE.md](ARCHITECTURE.md)). If Google still says
  *"This browser or app may not be secure"*, that is Google-side detection and there is no reliable
  fix inside the app.
- **Sound off** silences desktop notifications and the short chimes Slack and WhatsApp play through
  the page. This rests on a heuristic: detached `Audio()` objects with a normal URL, and Web Audio
  clips under 4 s. A chime that doesn't fit those rules may still be heard. Slack's own in-huddle
  join/leave blips may also be silenced while sound is off. Call audio, voice notes and videos are
  never affected. The webContents is never muted, because that would kill huddle audio.
- Notifications that a service shows from its **service worker** respect the sound switch, but
  clicking them may not switch to the right view.
- **Badges** come from each site's current page structure, following the Ferdium recipes. When Slack
  or WhatsApp redesign, a badge can stop updating until its selector is fixed in
  `src/preload/service.js`.
- **Slack's badge** counts mentions and DMs. Channels that are unread without a mention show as a
  grey dot, not a number.
- **macOS privacy prompts**: in development the prompts name "Electron". The built app is ad-hoc
  signed, so macOS may ask for mic, camera or screen access again after each rebuild. Screen sharing
  uses the macOS system picker (macOS 15+); older macOS gets a simple menu of screens and windows.
- **Passkeys by QR code** cover sign-in (`get()`) in the top frame of https pages only. Creating
  passkeys, passkeys in iframes, autofill (conditional) passkeys, extensions and "remember this phone"
  linking are not supported. The rpId check has no public-suffix list (see ARCHITECTURE). The first
  use triggers a macOS Bluetooth prompt; in development it may name the terminal or "ble-scan".
- No auto-update, code signing, notarisation or telemetry, by design.
