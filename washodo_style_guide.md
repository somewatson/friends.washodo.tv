# Washodo Ecosystem Style Guide

Based on analysis of `washodo.tv`, `puddotv.com`, and `somewatson.com`, this guide defines the visual language to be used for the Streamer Status page to ensure brand consistency.

> **Current Direction (as of the light-theme update):** The live `washodo.tv` site uses a **light "rice-paper" Material theme** — cream background (`#fbf9f4`), black primary, **hot-pink/magenta** secondary (`#b60076` / `#fd4eae` / `#ffafd1`), serif headlines (Source Serif 4), Inter body. **All new UI (public status pages, discord-setup, tools) should follow this light theme.** The Warden admin panel uses the same palette but keeps a **dark sidebar** (`#1b1c19`) for dashboard contrast, with light cream content surfaces. The purple/sky-blue "agency" palette below is retained only as a fallback reference.

## 1. Color Palette
The ecosystem uses a mix of "Modern Clean" (white/gray/sky-blue) and "Dark Mode" (deep grays/purples). For the status page, we will lean into the **Dark Mode** aesthetic to maintain a "dashboard" feel while incorporating brand accents.

### 1a. Current (light rice-paper) palette — use this for new UI
| Element | Color | Hex/CSS | Note |
| :--- | :--- | :--- | :--- |
| **Background ("rice paper")** | Cream | `#fbf9f4` | Body background |
| **Primary / Text** | Near-Black | `#1b1c19` | Headings and body text |
| **Accent (Secondary)** | Magenta | `#b60076` | Primary brand identifier (buttons, links) |
| **Accent Container** | Hot Pink | `#fd4eae` | Hero/CTA surfaces, watch buttons |
| **Accent Fixed** | Blush | `#ffd8e6` / `#ffafd1` | Badges, hover tints, pastel fills |
| **Surface / Cards** | White | `#ffffff` | Cards, modals |
| **Surface Container** | Light Gray | `#f0eee9` | Card alt backgrounds |
| **Outline / Borders** | Muted Gray | `#c4c7c7` / `#e4e2dd` | Borders, dividers |
| **Live Status** | Alert Red | `#ff4b4b` | Standard "Live" indicator |
| **Admin Sidebar** | Near-Black | `#1b1c19` | Warden admin sidebar background |

### 1b. Legacy (dark) palette — fallback only
| Element | Color | Hex/CSS | Note |
| :--- | :--- | :--- | :--- |
| **Primary Background** | Deep Dark | `#1a1a1a` or `#121212` | Common base for dark themes |
| **Card Background** | Dark Gray | `#2a2a2a` $\rightarrow$ `#333333` | Slight lift from background |
| **Accent Color** | Washodo Purple | `#a970ff` | Primary brand identifier |
| **Secondary Accent** | Sky Blue | `#38bdf8` | Used for links and underlines (`decoration-sky-400`) |
| **Text Primary** | Off-White | `#eee` or `#f3f4f6` | High readability |
| **Text Secondary** | Muted Gray | `#aaa` or `#9ca3af` | For descriptions and meta-data |
| **Live Status** | Alert Red | `#ff4b4b` | Standard "Live" indicator |

## 2. Typography
The sites favor clean, modern sans-serif fonts with occasional serif accents for a "studio" feel.

- **Primary Font**: `Inter`, `-apple-system`, `BlinkMacSystemFont`, `Segoe UI`, `Roboto`, `Helvetica`, `Arial`, `sans-serif`.
- **Headline Font (current rice-paper theme)**: `Source Serif 4`, serif — used for `h1`–`h5`, hero titles, card names, and the logo.
- **Font Weights**:
    - **Bold (600/700)**: Usernames, Section Titles.
    - **Regular (400)**: Stream titles, descriptions.
- **Styling**: Use of `italic` and `font-serif` for specific brand callouts (e.g., "Wasshoi").

## 3. Component Design (The "Card" Language)
The "creator-card" from `washodo.tv` is the primary reference:

- **Corners**: Consistent use of `border-radius: 8px` to `12px` (rounded but not fully pill-shaped).
- **Borders**: Thin, muted borders (`1px solid #444`) that glow or change color on hover (`border-color: #a970ff`).
- **Avatars**: Circular profile pictures (`border-radius: 50%`) with small status indicators overlaid.
- **Interactions**: 
    - **Hover**: Slight lift effect (`transform: translateY(-3px)`).
    - **Links**: Underlined accents with `underline-offset` and color transitions (Sky Blue $\rightarrow$ Purple).
- **Selectable cards (multi-select pickers)**: when a control means "pick N of these items", the **whole card is the toggle** — click anywhere on it to select/deselect, never a row of visible checkboxes. State is always visible: selected = Purple (`#a970ff`) border + a soft tint/glow with the corner badge filled as a **✓**; unselected = the same badge shows a hollow dot. Keep the real checkbox in the DOM (visually hidden) with `role="checkbox"` + `aria-checked` + `tabindex="0"` so it stays keyboard- and screen-reader-friendly (Tab → Enter/Space), let links inside the card keep their own behaviour (clicking "▶ Twitch" must not toggle), and provide "Select all / none" plus a live "N of M selected" counter. Reference implementation: `views/admin/clips-caption-missing.ejs`.

## 4. Layout Principles
- **Grid**: Responsive grid using `repeat(auto-fill, minmax(..., 1fr))` to handle various screen sizes.
- **Hierarchy**: 
    - Tier Titles $\rightarrow$ Streamer Cards $\rightarrow$ User Meta $\rightarrow$ Status.
- **Spacing**: Generous padding (`15px` to `20px`) and gap (`15px`) to prevent clutter.

## 5. Elements to Incorporate
- **The "Live" Badge**: A small, high-contrast badge with a pulsating red indicator.
- **The Link Style**: `text-decoration: none` on cards, but `underline decoration-sky-400` on specific text links.
## 6. Project Management & Documentation
- **Project Plans:** All technical and feature plans are located in the repository under the `/goals` folder. These files should be updated as the implementation progresses.
- **Persistence Guidelines:** 
    - **No JSON state files:** Never use `state.json` or similar loose JSON files for persistence.
    - **SQLite Only:** All application state, configurations, and persistent data must be stored in the SQLite database (`data/streamers.db`). This ensures atomic writes, better crash recovery, and avoids file system permission issues in containerized environments.
