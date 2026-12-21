# Ironbooks in winget (Windows Package Manager)

Once the listing is merged (not yet: see below), `winget install RealDealCPA-VR.Ironbooks`
installs Ironbooks without the browser download, so
Windows doesn't show "Windows protected your PC" for it: winget checks the installer against the
SHA-256 in these manifests before running it.

The manifests for each release live here (`<version>/`). They are published by a pull request to
[microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs) under
`manifests/r/RealDealCPA-VR/Ironbooks/<version>/`; Microsoft's checks run on the PR and a
moderator merges it, usually within a few days.

## Where the listing stands (checked 2026-12-20)

**Ironbooks is not in winget.** The one submission, 1.6.0 as
[microsoft/winget-pkgs#461397](https://github.com/microsoft/winget-pkgs/pull/461397) on
2026-10-25, passed Microsoft's validation but was closed unmerged on 2026-11-09 with the reason
"Stale CLA": a pull request to winget-pkgs is merged only once its author has signed Microsoft's
Contributor License Agreement, which the bot asked for on the PR and which was never signed.

To list it: sign the CLA (the bot's link on the new pull request, from the GitHub account that
opens it), then submit the newest folder here. `1.8.15/` is ready and passes `winget validate`:
the signed installer's SHA-256 from the release, and the `ibac` and `ibcx` file types that 1.6.0
did not have. For a later release, make its folder first (below). Until a pull request is merged,
`winget install RealDealCPA-VR.Ironbooks` finds nothing.

## A new release

1. Copy the previous version's folder and change `PackageVersion`, `InstallerUrl`,
   `ReleaseDate`, `ReleaseNotesUrl` and the `DisplayName` (`Ironbooks <version>`). Keep
   `FileExtensions` the same as `build.fileAssociations` in that release's `package.json`.
2. `InstallerSha256`: the SHA-256 GitHub keeps for the file attached to the release,
   `gh api repos/RealDealCPA-VR/Ironbooks/releases/tags/v<version> --jq '.assets[] | select(.name == "Ironbooks-Setup-<version>.exe") | .digest'`
   (it reads `sha256:<hash>`; write the hash in capitals), or download
   `Ironbooks-Setup-<version>.exe` from the release and run
   `(Get-FileHash Ironbooks-Setup-<version>.exe).Hash`. A signed installer has a different hash
   from the unsigned build, so always take the hash of the file attached to the release.
3. `winget validate --manifest packaging/winget/<version>`.
4. Submit: `wingetcreate submit packaging/winget/<version>` (needs a GitHub token), or open the
   pull request to microsoft/winget-pkgs by hand.

`ProductCode` (`1e5db7f1-93dd-5df9-90f5-5738b06d6083`) is the installer's uninstall key; it
comes from the app id `com.bookkeeperai.desktop` and doesn't change between versions.
