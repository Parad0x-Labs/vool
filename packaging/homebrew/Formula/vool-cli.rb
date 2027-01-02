class VoolCli < Formula
  desc "Zero-dependency terminal CLI and loopback web workbench for VOOL"
  homepage "https://vool.dev"
  version "1.1.6"
  license "Apache-2.0"

  on_macos do
    url "https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/vool-goblin-1.1.6-macos-universal.tar.gz"
    sha256 "e85863e0aa97ab59b07498f3fbb3a1bfcb26c9ff6afef20997627ed65bfb080e"
  end

  on_linux do
    url "https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/vool-goblin-1.1.6-linux-universal.tar.gz"
    sha256 "01f9e88bf9116ed719debfdca2ab2b32ca44eb7367b9ef7940fdc95acaaf0f95"
  end

  livecheck do
    url "https://github.com/Parad0x-Labs/vool/releases/latest"
    strategy :github_latest
  end

  depends_on "node"

  def install
    libexec.install Dir["*"]
    (bin/"vool").write <<~SH
      #!/usr/bin/env sh
      set -eu
      exec "#{Formula["node"].opt_bin}/node" --no-warnings "#{libexec}/bin/vool.mjs" "$@"
    SH
    (bin/"vool").chmod 0755
    (bin/"vool-goblin").write <<~SH
      #!/usr/bin/env sh
      set -eu
      PATH="#{Formula["node"].opt_bin}:${PATH:-}"
      export PATH
      exec "#{libexec}/goblin.sh" "$@"
    SH
    (bin/"vool-goblin").chmod 0755
  end

  test do
    assert_match "vool v#{version}", shell_output("#{bin}/vool --version")
    assert_match "VOOL CLI", shell_output("#{bin}/vool --help")
  end
end
