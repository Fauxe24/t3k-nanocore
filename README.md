# TONE3000 × NanoCore

Check it out here:
https://fauxe24.github.io/t3k-nanocore/

Browse, convert, and load **TONE3000** Neural Amp Modeler (**A2-Lite**) captures and **Cabinet IRs** directly onto your **Livtra NanoCore** (Firmware 1.2+) from your browser—over **USB-C** or **Bluetooth**.

## Features

- **TONE3000 Integration** — Sign in with your TONE3000 account to search the catalog, browse Trending, Latest, Favorites, Downloads, and Created tones, or use the official **T3K Picker** with built-in audio previews.
- **Automatic A2-Lite Conversion** — Extracts the 48 kHz A2-Lite submodel from TONE3000 `.nam` files and encodes it into the native NanoCore 1.2 `NA2L` format with full validation and CRC verification.
- **Automatic Cabinet IR Conversion** — Resamples `.wav` impulse responses to 48 kHz, applies optional minimum-phase conversion and a smooth 1,024-tap Hann taper, and peak-normalizes them for consistent output levels.
- **Live 30-Slot AMP & IR Management** — Syncs all 30 AMP slots and 30 IR slots from your pedal, lets you choose the exact target slot before uploading, customize the 15-character slot name, and rename existing slots.
- **Wired & Wireless Support** — Connect via **USB-C (WebMIDI)** or **Bluetooth (BLE-MIDI)**.
- **Local File Upload** — Drag and drop `.nam`, `.na2l`, or `.wav` files directly from your device without needing to sign in.
- **Mobile-Friendly Interface** — Responsive dark layout with a bottom navigation bar for switching between the tone browser and your NanoCore slots on phones and tablets.

## Browser Requirements

| Platform | USB-C (WebMIDI) | Bluetooth (BLE-MIDI) |
|---|---|---|
| **Windows / macOS / Linux** | Chrome or Edge | Chrome or Edge |
| **Android** | Chrome (USB-C OTG) | Chrome |
| **iPhone / iPad** | Not supported by iOS | **Bluefy** browser app |

## How to Use

### 1. Connect Your NanoCore
1. Make sure your NanoCore is running **Firmware 1.2 or later**.
2. Close **ToneCommand** on your computer or phone so it doesn't hold the MIDI/Bluetooth connection.
3. Click **USB** (with the pedal plugged in via USB-C) or **BT** (with Bluetooth enabled in NanoCore Settings) in the top bar.
4. Once connected, your 30 AMP slots and 30 IR slots will sync automatically.

### 2. Sign In to TONE3000
1. Click **Sign In** in the top-right corner and log in with your TONE3000 account.
2. Browse tones using **Search**, **Feeds & Library**, or the **T3K Picker** tab.

### 3. Load an AMP Model or Cabinet IR
1. Tap any tone card to view the models inside it, then click **Download & Stage** on the capture or IR you want.
   - *(Alternatively, open the **Local Files** tab and drop a `.nam`, `.na2l`, or `.wav` file from your device.)*
2. Pick your **Target NanoCore Slot** (1–30) from the dropdown or by tapping any slot in the **NanoCore Slots** panel.
3. Edit the **Slot Name** (up to 15 characters) if desired.
4. Click **Upload to NanoCore** and wait for the progress bar to reach 100%.

### Tips
- **Rename any slot** on your pedal at any time by clicking the **✎** icon next to it in the slot list.
- **Save converted files** locally with the **Save File** button to back up `.na2l` or `.ir.bin` binaries.
- **Minimum-phase IR conversion** is enabled by default in **⚙ Settings** to maximize clarity within the NanoCore's 1,024-tap IR window, and can be toggled off if you prefer raw phase.
