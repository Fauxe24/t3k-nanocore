# TONE3000 → NanoCore Loader

A zero-dependency static web app that connects **TONE3000** directly to a **Livtra NanoCore (Firmware 1.2+)** over **WebMIDI SysEx** — designed to be hosted directly on **GitHub Pages** (HTTPS, no build step, no local server required).

## Features
- **Search & Browse TONE3000** (Search, Trending/Latest/Favorites/Downloads/Created feeds, plus the official **TONE3000 Picker / Select Flow**).
- **Automatic A2-Lite → `NA2L` Encoding**: extracts the 3-channel, 23-layer, 1,871-weight A2-Lite submodel from TONE3000 `.nam` files and packs it into the exact 7,516-byte NanoCore 1.2 `NA2L` binary with IEEE 802.3 CRC-32.
- **Automatic `.wav` → NanoCore IR Conversion**: resamples to 48 kHz, optionally converts to minimum-phase, truncates to 1,024 taps with a Hann taper, peak-normalizes, and outputs raw little-endian `float32[]`.
- **Live 30-Slot AMP & IR Bank**: reads all 30 AMP slots (`0x36`) and 30 IR slots (`0x56`) directly from the NanoCore, lets you pick the exact target slot, customize the 15-character slot name, and upload via `NC70/NC71` SysEx (`0x31`–`0x35` for AMP, `0x51`–`0x55` for IR).
- **Local File Drop**: drag & drop `.nam`, `.na2l`, or `.wav` files directly.
