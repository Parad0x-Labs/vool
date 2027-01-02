cask "vool" do
  arch arm: "AppleSilicon_arm64", intel: "Intel_x64"

  version "1.1.6"
  sha256 arm:   "a9e72b09b1e32b4505c87e7e03d10d99986fce50b6d6e7677076dad06f1d720d",
         intel: "93b17f19e5ae48fe3331aea9b966bb2d0be99a93edd1177ad35d1deff65516cf"

  url "https://github.com/Parad0x-Labs/vool/releases/download/v#{version}/VOOL_#{version}_#{arch}.dmg"
  name "VOOL"
  desc "Zero-dependency local and cloud AI personal and coding workstation"
  homepage "https://vool.dev"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: :ventura

  app "VOOL.app"
  binary "#{appdir}/VOOL.app/Contents/Resources/resources/runtime/bin/vool"

  postflight_steps do
    run "/usr/bin/xattr", args: ["-cr", "{{appdir}}/VOOL.app"]
  end

  zap trash: [
    "~/Library/Application Support/VOOL-Goblin",
    "~/Library/Caches/com.vool.goblin.desktop",
    "~/Library/Preferences/com.vool.goblin.desktop.plist",
    "~/Library/Saved Application State/com.vool.goblin.desktop.savedState",
    "~/Library/WebKit/com.vool.goblin.desktop",
  ]
end
