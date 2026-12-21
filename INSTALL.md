# Installing Ironbooks (desktop)

On Windows you do **not** need Node, a terminal, or the dev server to use the app. There are two
ways to get a clickable desktop icon; for a Mac or Linux, see
[macOS and Linux](#macos-and-linux-build-it-yourself). Both run the fully self-contained app (it
starts its own local server + embedded database internally).

## Option A — Installer (recommended; creates a Desktop icon)

1. Get **`Ironbooks-Setup-1.8.15.exe`** from the
   [latest release](https://github.com/RealDealCPA-VR/Ironbooks/releases/latest) (or the `release/`
   folder after a build).
2. Double-click it. The installer:
   - installs for your Windows user only (no admin password needed), into
     `C:\Users\<you>\AppData\Local\Programs\Ironbooks` (the install folder can't be changed),
   - **creates an "Ironbooks" icon on your Desktop and in the Start Menu**,
   - launches the app when it finishes.
3. From then on, just double-click the **Ironbooks** desktop icon to open it. That's it.

**Windows warns about it?** The installer is signed by **RealDealCPA.Ai LLC** (from version
1.7.19). Windows SmartScreen also weighs how many people have downloaded a publisher's files, so it
can still say "Windows protected your PC" for a while: check that the publisher reads
RealDealCPA.Ai LLC, then choose **More info** and **Run anyway**. Versions up to 1.7.18 were not
signed; on Windows 11 with **Smart App Control** turned **On**, those are blocked outright, with no
"Run anyway" button (Windows Security > App & browser control > Smart App Control).

To uninstall: Settings → Apps → Ironbooks → Uninstall. Your company files and backups are not
deleted.

## Option B — Portable (no install)

Use **`Ironbooks-1.8.15.exe`** (the portable build). Double-click to run it directly — nothing is
installed. To get an icon, right-click it → *Send to → Desktop (create shortcut)*, or drag it to the
taskbar to pin it.

The portable file is not updated in place. To move to a new version, download the new portable
`Ironbooks-<version>.exe` from the [latest release](https://github.com/RealDealCPA-VR/Ironbooks/releases/latest)
and use it instead of the old one; your company files are not inside it and stay where they are.

## macOS and Linux (build it yourself)

There is no download for macOS or Linux yet: each release has the Windows files only. Build the app
on the Mac or Linux computer you will use it on (each system builds its own kind of file). You need
[Node.js](https://nodejs.org) 24, the version the release build uses, and Git:

```bash
git clone https://github.com/RealDealCPA-VR/Ironbooks.git
cd Ironbooks
npm install --legacy-peer-deps
npm run desktop:dist     # a Mac makes a .dmg in release/; Linux makes an .AppImage and a .deb there
```

- **Mac:** open the `.dmg` and drag Ironbooks to Applications.
- **Linux:** make the `.AppImage` executable (`chmod +x`) and run it, or install the `.deb`
  (`sudo apt install ./release/<the .deb file>`).
- A copy you build does not update itself, as the releases have no macOS or Linux files. To move
  to a new version, run `git pull` and build again; your company files are not inside the app and
  stay where they are.
- The working copy, safety copies, automatic backups and settings described below are in
  `~/Library/Application Support/Ironbooks` on a Mac and `~/.config/Ironbooks` on Linux, instead of
  the `AppData` folders.

## Where your data lives

Your books are in the **company file** you chose when you made it (File > New Company): one file,
such as `ABC Company.ironbooks`, in Documents by default or wherever you saved it (a local folder, a
USB drive or the office file server). That file is what you back up, copy or hand to your accountant.

Ironbooks also keeps, on this computer:

- a **working copy** of the open company file in `C:\Users\<you>\AppData\Local\Ironbooks\Working\`.
  Changes land there first and are saved into the company file a few seconds later, and when you
  close it. It is only a cache: don't use it as a backup, and don't delete it — after a crash it
  holds any changes not yet saved into the company file;
- **safety copies** made before a restore, an upgrade or Condense Data, next to that working copy
  (`pre-op-backups`);
- **automatic backups** (`.bka` files) in `C:\Users\<you>\AppData\Roaming\Ironbooks\backups\`,
  unless you choose another folder in Back Up and Restore, and the app's settings (recent files,
  window position). Company files made by versions before the single-file format are in
  `AppData\Roaming\Ironbooks\companies\` (or `AppData\Roaming\BookKeeper AI\` for very old installs).

Your company data stays on your computer, or wherever you keep the company file: Ironbooks never
stores it in the cloud. What can go out is listed in [PRIVACY.md](./PRIVACY.md): the check for app
updates, which is on by default and sends only the app version and platform, and AI, email and the
other services only once you turn them on.

**To back up:** File > Back Up Company… > **Back up now** (choose a
backup folder on a USB drive or another disk first), or copy the `.ironbooks` file itself while it is
closed in Ironbooks.

## Building the installer yourself (developers)

```bash
npm install
npm run desktop:dist     # on Windows: release/Ironbooks-Setup-<version>.exe + the portable Ironbooks-<version>.exe
```

- The installer is **code-signed** if you set `CSC_LINK` / `CSC_KEY_PASSWORD` (see SIGNING.md).
  Without a trusted CA certificate, Windows SmartScreen may warn on first run ("More info → Run anyway"),
  and Smart App Control (when On) blocks it; a real cert removes that. The app itself is unaffected.
- `npm run desktop:pack` makes an unpacked build in `release/win-unpacked/` (no installer) for quick testing.

## Developer-only shortcut (run the dev build from an icon)

If you're developing and want a desktop icon that launches the live dev app (`npm run desktop`) instead
of installing, run once:

```powershell
npm run make-dev-shortcut
```

This creates an "Ironbooks (Dev)" shortcut on your Desktop that starts the dev server + window.
(End users should use Option A or B instead — those don't need Node installed.)
