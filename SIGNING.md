# Code Signing

An unsigned installer makes Windows SmartScreen say "Windows protected your PC" (unknown
publisher) when people download it. Signing removes that. The release workflow
(`.github/workflows/release.yml`) signs automatically as soon as ONE of these is set up in the
GitHub repository. With none set up the release stops before it builds anything, so a deleted
or renamed secret cannot quietly give an unsigned release; to publish unsigned on purpose, set
the repository variable `ALLOW_UNSIGNED_RELEASE` to `true`.

## Turn on signing for releases (GitHub)

**Azure Artifact Signing (Microsoft's signing service, formerly "Trusted Signing" — the route
this project uses):**
1. In the Azure portal (a paid Azure subscription is needed): create an **Artifact Signing
   account**.
   Note its region's endpoint, for example `https://eus.codesigning.azure.net/` (East US).
2. In the account: **Identity validation** → New → Public. Microsoft checks the name that will
   appear as the publisher (an organization, or an individual developer where offered). This can
   take a few days.
3. When it is approved: **Certificate profiles** → Create → *Public Trust*, using that identity.
4. Microsoft Entra ID → **App registrations** → New registration (for example
   `ironbooks-release-signing`) → Certificates & secrets → New client secret. Note the
   Directory (tenant) ID, Application (client) ID and the secret's value.
5. Back on the Artifact Signing account → Access control (IAM) → Add role assignment →
   **Artifact Signing Certificate Profile Signer** → the app registration from step 4.
6. GitHub → the repository → Settings → Secrets and variables → Actions:
   - secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` (step 4);
   - variables `AZURE_SIGNING_ENDPOINT` (step 1), `AZURE_SIGNING_ACCOUNT` (the Artifact Signing
     account's name), `AZURE_CERT_PROFILE` (step 3's profile name) and `AZURE_PUBLISHER_NAME`
     (the validated name, exactly as the certificate shows it — the CN).
7. Prove the set-up before a release depends on it: Actions → **Signing check** → Run workflow
   (`.github/workflows/signing-check.yml`). It signs a test build, checks the signature and that
   the publisher name matches `AZURE_PUBLISHER_NAME`, and publishes nothing.
8. Tag a release as usual. electron-builder signs the app, the installer and the portable
   build while it builds. If only some of the settings are there, the release stops with a
   message naming the missing one instead of shipping unsigned.

Azure's certificates last only a few days and renew themselves; nothing needs replacing each
year. Two things do expire: the app registration's client secret (24 months at most — create a
new one and set `AZURE_CLIENT_SECRET` again) and the identity validation (Microsoft sends
reminders from 60 days before).

**SignPath Foundation (free for open source — the route this project applied for):**
1. When the SignPath application is approved, create the project and a signing policy there.
2. Repository → Settings → Secrets and variables → Actions:
   - secret `SIGNPATH_API_TOKEN` — a SignPath CI user's API token;
   - variable `SIGNPATH_ORGANIZATION_ID`;
   - variable `SIGNPATH_PUBLISHER_NAME` — the publisher on the SignPath certificate, exactly as
     the certificate shows it (its CN). SignPath signs after the build, so the workflow cannot
     read the name from the certificate and needs it here. Check it against a file SignPath has
     signed: `(Get-AuthenticodeSignature .\file.exe).SignerCertificate.Subject` shows `CN=…`.
     A wrong name makes installed copies refuse every later update;
   - variables `SIGNPATH_PROJECT_SLUG` (default `Ironbooks`) and `SIGNPATH_SIGNING_POLICY_SLUG`
     (default `release-signing`) if yours differ.
3. Tag a release as usual. The workflow builds the installers with the publisher name in the
   app's update settings, has SignPath sign them, rebuilds the update feed for the signed files
   (`scripts/refresh-update-info.mjs` — the sha512 and block map change when a file is signed,
   and installed copies check them), then publishes. If `SIGNPATH_API_TOKEN` is set but
   `SIGNPATH_PUBLISHER_NAME` is not, the release stops with a message instead of shipping.

**A code-signing certificate you bought (OV/EV) as a .pfx file:**
1. Secrets `WIN_CSC_LINK` (the .pfx, base64-encoded: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("cert.pfx"))`)
   and `WIN_CSC_KEY_PASSWORD`.
2. Tag a release: electron-builder signs every file while it builds, and reads the publisher
   name (the certificate's CN) from the .pfx itself.

**Updates check the publisher (all three routes).** The publisher name is written into the
app's update settings when the release is built: `AZURE_PUBLISHER_NAME` for Azure,
`SIGNPATH_PUBLISHER_NAME` for SignPath, the certificate's own name for a .pfx. From the first
signed release on, installed copies accept only updates signed by that publisher, so keep
signing turned on for later releases and keep the same publisher name: an update signed under a
different name is refused too. Copies of earlier, unsigned versions update to the first signed
release as usual.

Signed downloads name the publisher instead of "Unknown publisher". SmartScreen also weighs how
many people have downloaded a publisher's files, so for a brand-new publisher it can still show
its warning for the first downloads, whichever kind of signing is used; that fades as people
download and run the signed installer.

## Signing a local build

The installer build supports Authenticode signing via electron-builder's standard env vars.

## With a real (trusted) certificate — production
Obtain a code-signing certificate from a CA (DigiCert, Sectigo, etc.). Then:

```powershell
$env:CSC_LINK = "C:\path\to\your-cert.pfx"
$env:CSC_KEY_PASSWORD = "your-cert-password"
npm run desktop:dist
```

The resulting installer is trusted by Windows SmartScreen once the cert has reputation.
For macOS notarization also set `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`.

## With a self-signed certificate — local/testing
A self-signed cert is generated at `build/code-sign.pfx` (password `bookkeeper-dev`, gitignored).
This produces a **signed** installer; Windows will still warn because the cert isn't CA-trusted —
install the cert into "Trusted Root Certification Authorities" to remove the warning on your own machine.

```powershell
$env:CSC_LINK = "build\code-sign.pfx"
$env:CSC_KEY_PASSWORD = "bookkeeper-dev"
npm run desktop:dist
```

Regenerate the self-signed cert:
```powershell
$p = ConvertTo-SecureString "bookkeeper-dev" -Force -AsPlainText
$c = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Ironbooks (Self-Signed)" -CertStoreLocation Cert:\CurrentUser\My
Export-PfxCertificate -Cert $c -FilePath build\code-sign.pfx -Password $p
Remove-Item "Cert:\CurrentUser\My\$($c.Thumbprint)"
```
