# Regia Monitor Spia

Client-side broadcast confidence monitor and teleprompter designed for studio control rooms and multi-display production environments. Operates entirely in the browser without server dependencies, external runtimes, or build steps.

---

## Overview

Regia Monitor Spia separates operator controls from the talent display across two browser contexts:

- **Control Room Console (`index.html`)**: Interactive dashboard for the operator to toggle active modules, adjust typographic scaling, manage live talent prompts, set teleprompter scroll rates, and preview the stage output.
- **Stage Confidence Monitor (`index.html?stage=true`)**: Minimal, high-contrast, distraction-free display intended for full-screen projection on talent-facing monitors or secondary displays.

State changes are dispatched with sub-millisecond latency between windows running on the same origin.

---

## Architecture

```
┌─────────────────────────────────┐                             ┌─────────────────────────────────┐
│     Operator Console (Tab 1)    │                             │      Stage Monitor (Tab 2)      │
│     origin: /index.html         │                             │      origin: /?stage=true       │
│                                 │                             │                                 │
│  - Module Selector              │      BroadcastChannel       │  - Scalable Clock Element       │
│  - Prompt & Notes Editor        │ ──────────────────────────> │  - High-Contrast Prompt View    │
│  - Scroll Velocity Control      │  'stage_monitor_sync_channel'│  - Synchronized Prompter        │
│  - Local Preview Render         │                             │  - OBS / WebRTC Pass-Through    │
└─────────────────────────────────┘                             └─────────────────────────────────┘
                 │                                                               │
                 │               localStorage 'storage' event                    │
                 └───────────────────────────────────────────────────────────────┘
                                           (Fallback IPC)
```

### Inter-Process Communication (IPC)

Synchronization relies on a dual-layer strategy:

1. **Primary: `BroadcastChannel` API**  
   State payloads (`SYNC_STATE`) are posted across browsing contexts via `BroadcastChannel('stage_monitor_sync_channel')`. Delivery is synchronous within the event loop of receiving windows.

2. **Fallback: `StorageEvent` Listener**  
   Every state update commits to `localStorage` under `stage_monitor_app_state_v2`. Detached or cross-window contexts receive the native `storage` event, ensuring complete fault tolerance if `BroadcastChannel` is restricted by browser context policies.

3. **Network / LAN Sync (Cloudflare Workers + WebRTC)**  
   When deployed on Cloudflare (`worker.js` + `wrangler.jsonc`), devices on the same LAN automatically discover each other via `CF-Connecting-IP` over WebSocket (`/ws` with Hibernation API) without manual room codes, while OBS/Webcam feeds stream peer-to-peer via WebRTC (`RTCPeerConnection`). All state lives strictly in RAM (no SQLite persistence) and is protected by device approval, single-control session lock (`controlToken`), and Origin validation.

---

## Browser Throttling & Power Management Mitigations

Standard browser implementations (specifically Chromium, Microsoft Edge, and Safari) aggressively optimize resource consumption on unfocused windows and inactive monitors. This typically manifests as:

- **Sleeping Tabs / Tab Freezing**: Microsoft Edge freezes JavaScript execution on windows located on secondary monitors if they do not receive pointer input within a specific threshold.
- **Timer Throttling**: Main-thread `setInterval` intervals are throttled from 1000 ms down to 60,000 ms once a window is occluded or loses active focus.
- **Display Power Management (DPMS)**: The host operating system dims or puts secondary monitors to sleep during static live broadcasts.

To ensure uninterrupted operation in continuous production environments, the engine implements three distinct mitigations:

| Vector | Failure Mode | Mitigation Implemented |
| :--- | :--- | :--- |
| **Edge Sleeping Tabs** | Process frozen after inactivity | Continuous inaudible `AudioContext` loop (`gain = 0.00001`). Chromium explicitly exempts browsing contexts with active audio output from tab suspension. |
| **Timer Throttling** | Clock jumps / irregular ticks | Inline `Web Worker` thread ticker. Worker timing is decoupled from the main thread layout engine and runs unaffected by DOM occlusion. |
| **System Screen Sleep** | Display blackout | `navigator.wakeLock` request with automated renewal hooks on `visibilitychange` and user interaction. |

---

## Display Configurations

The display engine supports three layout modes:

- **Single Column (`single`)**: Standard full-width viewport displaying the enabled modules sequentially.
- **Mirroring Completo (`mirror-complete`)**: Splits the viewport into two identical 50/50 columns side-by-side. Intended for dual stage monitors driven by a single multi-head video output.
- **Mirroring Separato (`mirror-separated`)**: Two distinct columns with independent text channels, font scaling, and color themes. Allows directing tailored instructions to two different presenters simultaneously.

---

## Modules

- **Clock**: System time display with responsive sizing (24px to 260px) and instant formatting (`HH:MM:SS` and localized Italian date).
- **Textarea**: High-contrast messaging channel for cues and status notices with custom font scaling up to 180px. Includes standard broadcast presets (*IN ONDA*, *1 MINUTO*, *30 SECONDI*, *CAM 1*, *CAM 2*, *PAUSA*).
- **Teleprompter (Gobbo)**: Smooth scroll engine with speed increments from 0.25x to 15x. Position is synchronized bidirectionally across the IPC channel.
- **Video Feed**: Direct WebRTC loopback capturing local cameras or OBS Virtual Camera via `navigator.mediaDevices.getUserMedia`.
- **Rundown Notes**: Multi-line production notes and rundown tracking visible to stage talent.

---

## Keyboard Controls

Keyboard events are handled globally and suppressed automatically when focused inside input fields or textareas:

| Key | Context | Action |
| :--- | :--- | :--- |
| <kbd>Space</kbd> | Console & Stage | Toggle Teleprompter playback (Play / Pause) |
| <kbd>F</kbd> | Console & Stage | Toggle native Fullscreen mode |
| <kbd>R</kbd> | Console & Stage | Rewind Teleprompter to initial position |
| <kbd>Double Click</kbd> | Stage Monitor | Toggle native Fullscreen mode |

---

## Usage

### Direct Execution
The application requires no compilation or build pipeline. Open `index.html` directly in any modern browser:

```bash
open index.html
```

### Static HTTP Server (Local Only)
For full compliance with the Screen Wake Lock API and camera device permissions on the local machine, serve the repository over `http://localhost`:

```bash
# Python 3
python3 -m http.server 8080

# Node.js
npx serve .
```

### Cloudflare Workers (Serverless, Auto-Discovery LAN)
L'app può girare in modalità completamente serverless su **Cloudflare Workers** (piano Free supportato) con Static Assets, Durable Object in-memory (nessun salvataggio su SQLite) e WebRTC P2P per lo streaming video OBS/Webcam verso altri dispositivi nella stessa LAN.

#### Deploy tramite Repository GitHub (Consigliato)
1. **Carica il repository su GitHub** assicurandoti che siano presenti `index.html`, `worker.js`, `wrangler.jsonc` e `.assetsignore`.
2. Accedi alla **Cloudflare Dashboard** → **Workers & Pages** → **Create** → **Workers** → **Import a repository** (collega il tuo account GitHub e seleziona questo repository).
3. Configura le impostazioni di build e deploy:
   - **Project name**: `regia-monitor-spia` (o il nome definito in `wrangler.jsonc`)
   - **Build command**: *(lascia vuoto, non serve alcuna build)*
   - **Deploy command**: `npx wrangler deploy`
   - **Root directory**: `/`
4. Clicca **Save and Deploy**. Ogni `git push` sul branch principale aggiornerà automaticamente il Worker.
5. *(Opzionale)* Collega un dominio personalizzato (es. `regia.xyz.com`) da **Workers & Pages** → seleziona il Worker → **Settings** → **Domains & Routes** → **Add** → **Custom domain**.

#### Deploy da terminale (Wrangler CLI)
```bash
npx wrangler deploy
```

#### Utilizzo in Rete / LAN / VPN su Cloudflare
- **Console di Regia (PC)**: apri `https://<tuo-dominio>/` (es. `https://regia.xyz.com/`). La configurazione resta salvata in `localStorage` e il `controlToken` in `sessionStorage` permette di ricaricare o riconnettersi senza perdere il ruolo di regia.
- **Monitor Spia (altro dispositivo nella stessa LAN o VPN full-tunnel)**: apri `https://<tuo-dominio>/stage` (oppure `/?stage=true` o `/` per rilevare la regia attiva).
- **VPN split-tunnel (es. Tailscale, ZeroTier, VPN aziendali) o rete esterna**: clicca **Link VPN / Remoto** nel pannello *Monitor Spia in Rete (LAN)* per generare un link con stanza dedicata (`https://<tuo-dominio>/stage/<CODICE>`); lo streaming video WebRTC utilizza anche STUN (`stun.cloudflare.com`) per attraversare NAT/VPN.
- **Privacy & Sicurezza**: i nuovi dispositivi restano *in attesa di autorizzazione* finché non clicchi **Approva** dalla Console di Regia (oppure attivi **Auto-approva nuovi schermi nella LAN** in reti private). Un secondo dispositivo non può prendere il controllo mentre la tua regia è attiva, a meno che non clicchi **Prendi Controllo** (con eventuale `REGIA_KEY`).
- **Protezione Console di Regia (`REGIA_KEY`, opzionale ma consigliata)**:
  - Imposta il secret `REGIA_KEY` su Cloudflare (`npx wrangler secret put REGIA_KEY` oppure in **Settings → Variables and Secrets** del Worker).
  - Solo la Console di Regia richiederà la chiave (salvata nel browser); i **Monitor Spia (`/?stage=true`) non richiedono alcun login** e continuano a connettersi con approvazione a 1 click.

### Studio Multi-Monitor Deployment

1. Open `http://localhost:8080/index.html` on the primary operator monitor.
2. Click **"Apri Monitor Spia (Schermo 2)"** in the top navigation bar.
3. Move the spawned window (`?stage=true`) to the secondary/stage monitor.
4. Press <kbd>F</kbd> to enter full-screen mode.
5. All controls executed from the operator dashboard reflect instantaneously on the stage display.

---

## State Schema

The synchronized state structure stored under `stage_monitor_app_state_v2` adheres to the following specification:

```typescript
interface AppState {
  modules: {
    clock: boolean;
    textarea: boolean;
    prompter: boolean;
    webcam: boolean;
    notes: boolean;
  };
  columnMode: 'single' | 'mirror-complete' | 'mirror-separated';
  themeLeft: {
    bg: string;     // Hex color, e.g. '#000000'
    text: string;   // Hex color, e.g. '#10b981'
  };
  themeRight: {
    bg: string;
    text: string;
  };
  liveTextLeft: string;
  liveTextRight: string;
  textSizeLeft: number;    // px value (20 - 180)
  textSizeRight: number;
  clockSize: number;       // px value (24 - 260)
  notesText: string;
  prompter: {
    text: string;
    speed: number;         // Float (0.25 - 15)
    isPlaying: boolean;
    scrollPos: number;
  };
  activeCameraId: string;
}
```

---

## Tech Stack

- **Markup & Logic**: HTML5, ES2022 JavaScript, Web Workers, Web Audio API, Screen Wake Lock API, WebRTC MediaStream API.
- **Styling**: Tailwind CSS (Utility classes), CSS Grid / Flexbox.
- **Icons**: Lucide Icons.

---

## License

MIT License. See [LICENSE](LICENSE) for details.
