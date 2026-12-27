# The first Microsoft Store submission

Made by hand once; after that `store.yml` submits each release. The listing text is in [listing.json](listing.json).

- **Package:** the `msix` artifact of the Microsoft Store workflow (`gh workflow run store.yml`), once `Package.appxmanifest` has the real Identity Name. It's unsigned on purpose: the Store signs it.
- **Category:** Developer tools. **Price:** free, every market.
- **Privacy policy:** https://github.com/Ashutosh-Vijay/design-studio/blob/main/PRIVACY.md
- **Website:** https://ashutosh-vijay.dev/design-studio/. **Support:** issues@ashutosh-vijay.dev
- **Collects personal information:** no. **Age rating:** no user content sharing, no purchases.
- **What's new:** leave it empty the first time.
- **Screenshots:** at least one, 1366x768 or larger, from `docs/screenshots/` (the Library API showcase only, never a real organization).

**Why runFullTrust** (the field stops at 500 characters):

> Win32 desktop app packaged as MSIX; it needs runFullTrust to run at all. It starts its bundled Java runtime as a child process to check API specifications locally with the AMF engine, reads and writes the project folders the user opens, and listens only on 127.0.0.1: for the browser sign-in to return to, for a local mock of the user's API, and for optional AI tools on the same computer. It works offline and goes online only when the user signs in to Anypoint or uses a feature that needs it.
