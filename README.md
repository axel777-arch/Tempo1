# TEMPO

TEMPO is a local-first desktop task manager built with Electron, React, TypeScript, and SQLite. Electron provides its own Chromium runtime, so the app does not require the .NET Desktop Runtime or Microsoft WebView2. The interface includes task, calendar, focus, analytics, profile, and settings workflows with an obsidian glass design.

Task data stays in the Windows app-data directory. Google sign-in is optional and is used only for account identity; tasks are not synchronized or uploaded.

## Requirements

- Windows 10 or Windows 11
- Node.js 20.19+ (Node.js 22+ recommended)
- npm

## Run from source

```powershell
npm install
npm run dev
```

The development app uses a local Vite server. To create a production build:

```powershell
npm run typecheck
npm test
npm run build
npm start
```

`npm run dev` launches Vite in Electron. `npm run build` builds the renderer and Electron main process. To build the Windows installer:

```powershell
npm run dist
```

The installer is written to `release\TEMPO-1.5.0-Electron\`. Electron bundles Chromium and its runtime, avoiding WebView2 startup failures on Windows 10. Existing task data remains in `%APPDATA%\taskline\taskline.sqlite`.

To build a portable Linux x64 package:

```bash
npm run dist:linux
```

The Linux ZIP is written to `release\TEMPO-1.5.0-Electron\`. Extract it on Linux and run the included `tempo` executable. Linux task data is stored in the user's `taskline` app-data directory.

### Optional Supabase Google sign-in

1. Copy `.env.example` to `.env.local` and set `VITE_SUPABASE_URL` plus `VITE_SUPABASE_PUBLISHABLE_KEY` (or `VITE_SUPABASE_ANON_KEY`) from your Supabase project. These are public client values; never put a `service_role` or secret key in this file.
2. In Supabase, enable the Google provider with the Google OAuth client ID and secret. Google Cloud's authorized redirect URI must be Supabase's exact provider callback URL.
3. In **Supabase > Authentication > URL Configuration**, add `tempo://auth/callback` to the allowed redirect URLs.
4. In Google Cloud, keep the consent screen in Testing and add your account as a test user.
5. Restart the development app, then open **Profile > Continue with Google**. OAuth opens in your browser and returns to TEMPO through the registered `tempo://` protocol.

The public Supabase values are embedded into the renderer at build time. Configure `.env.local` before `npm run build` or `npm run dist`. Signing in does not transfer local tasks. The account feature currently supports Google OAuth; username/password login and a browser-based web app are not implemented. Existing SQLite task data is reused; sign in again after migrating from an Electron build.

## Windows startup and tray

The **Launch when I sign in** preference is enabled by default. TEMPO opens directly to **Dashboard** when Windows starts, unless **Start minimized** is enabled. Turn **Launch when I sign in** off in **Settings > General** to remove the login item. The setting is applied immediately.

Closing the main window hides TEMPO in the system tray by default. Use **Open TEMPO** to show it again, or choose **Exit** from the tray menu to stop background reminders. **Start minimized** controls whether Windows sign-in and ordinary app launches show the main window.

To verify startup behavior after installing:

1. Open TEMPO > **Settings > General** and confirm **Launch when I sign in** is on.
2. Sign out of Windows and sign in again. TEMPO should open to **Dashboard**, or stay in the tray if **Start minimized** is on.
3. Open the tray menu to restore the workspace. Turn off **Launch when I sign in** to disable future automatic launches.

## Application updates

Packaged builds check GitHub Releases for updates. To publish a release, bump the version in `package.json`, then push a matching `v<version>` tag.

## Features

- Prioritized task list, quick add, task editing, postpone/reschedule, and manual ordering. Completed tasks move to a separate section and can be reopened and completed again at any time.
- Starting a task begins a countdown using its estimated duration. When time runs out, TEMPO asks whether the task is finished; completed tasks do not receive the expiry prompt.
- Task activity analysis with completion trends, time-of-day, category, and weekday summaries from local task history. TEMPO does not track time spent in the app or activity in other apps.
- Local display-name profile, optional Supabase Google account, and ten persistent appearance palettes (five light and five dark).
- Collapsible navigation rail that expands on hover and can be pinned across sessions.
- Adjustable interface size from 90% to 130%, saved locally in Settings.
- Month, week, and day calendar views. Drag calendar entries to another date; scheduled sessions and deadlines are tracked separately.
- Completing a non-recurring task keeps it as a single entry; recurring tasks generate their next occurrence when completed.
- Organize work with project names and tags, task checklists, and task dependencies. Recurring tasks can repeat daily, weekly, monthly, or at a custom day interval.
- Dedicated Focus tab in the navigation with a customizable 1–180 minute timer, optional task linking, locally stored session history, and focus-time analytics.
- Local analytics, task search/filtering, JSON task import/export, and SQLite backup/restore.
- Tray-resident hourly, deadline, scheduled-start, overdue, custom-reminder, daily-planning, and end-of-day notifications with persisted duplicate prevention.
- Keyboard shortcuts: `Ctrl+N` new task, `Ctrl+Shift+N` quick add, `Ctrl+K` search, `Ctrl+1/2/3` dashboard/calendar/Analysis, and `Esc` close.

## Storage and privacy

SQLite remains at `%APPDATA%\taskline\taskline.sqlite` so existing installations keep their local data. JSON exports and SQLite backups are written only to a location selected by the user. Task content remains local. Supabase handles the optional account email and encrypted local session credentials; TEMPO does not monitor activity outside the app. Username/password login, email OTP registration, and a web version still require additional backend and client work.
