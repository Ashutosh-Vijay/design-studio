cask "design-studio" do
  arch arm: "aarch64", intel: "x64"

  version "0.0.0"
  sha256 arm:   "0000000000000000000000000000000000000000000000000000000000000000",
         intel: "0000000000000000000000000000000000000000000000000000000000000000"

  url "https://github.com/Ashutosh-Vijay/design-studio/releases/download/v#{version}/Design.Studio_#{version}_#{arch}.dmg"
  name "Design Studio for MuleSoft"
  desc "Design MuleSoft Anypoint API specs with live validation"
  homepage "https://ashutosh-vijay.dev/design-studio/"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on :macos

  app "Design Studio.app"

  # The app is ad-hoc signed, not notarized (no Apple Developer account), so
  # macOS would call the quarantined download "damaged". Clear the flag.
  postflight_steps do
    run "xattr", args: ["-cr", "{{appdir}}/Design Studio.app"]
  end

  zap trash: [
    "~/Library/Application Support/com.designstudio.desktop",
    "~/Library/Caches/com.designstudio.desktop",
    "~/Library/Preferences/com.designstudio.desktop.plist",
    "~/Library/Saved Application State/com.designstudio.desktop.savedState",
    "~/Library/WebKit/com.designstudio.desktop",
  ]
end
