import { requireValue, type Release } from "./contracts.js";

type Platform = { os: string; arch: string };
const host: Platform = { os: process.platform, arch: process.arch };

function pin(tag: string, artifact: string, size: number, sha256: string): Release {
  const name = `llama-${tag}-bin-${artifact}`;
  return Object.freeze({
    tag, name, size, sha256,
    url: `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/${name}`,
  });
}

export const RELEASES = Object.freeze({
  arm64: pin("b13805", "macos-arm64.tar.gz", 17971972,
    "5b5650479549b1f7d0d0a72d3155908a367d853402b3793b78609d8e15c6841b"),
  // Upstream does not ship an Intel Mac archive for b13805.
  x64: pin("b12608", "macos-x64.tar.gz", 12362265,
    "e02a20d09d4e57c5bc68a0fdc170ce3d835ecb082d24934576587e9d7d93163b"),
});

const releases = new Map<string, Release>([
  ["darwin-arm64", RELEASES.arm64],
  ["darwin-x64", RELEASES.x64],
  ["linux-x64", pin("b13805", "ubuntu-x64.tar.gz", 24877904,
    "6c2631f792b1e86b9da1f8b9863b8013029a0a435f6091ce5f2c0c598261fad4")],
  ["win32-x64", pin("b13805", "win-cpu-x64.zip", 27822940,
    "af28a189f4e95251f042aae6cca8a7574164f8bab1f3884db5403ef808d5a1fd")],
]);

// Only known full identities can authenticate an existing pre-update installation.
const previous = new Map<string, Release>([
  ["darwin-arm64", pin("b12608", "macos-arm64.tar.gz", 16576422,
    "8c1909d59cf2bbe9c973df786fcf7505c13bcb0d3eb33e8d957bd0f78f805090")],
  ["linux-x64", pin("b12608", "ubuntu-x64.tar.gz", 23185237,
    "437a78088609f8faac6eddb8654614a0bafd761d3e9803b304c1b623074f599c")],
  ["win32-x64", pin("b12608", "win-cpu-x64.zip", 25009019,
    "7f83ea573f23eb3233ccea0ef4dbcb6eb84aec4b558034e39f08270989f4c3c6")],
]);

export const SUPPORTED_PLATFORMS = Object.freeze([...releases.keys()]);

export function previousRelease(platform: Platform = host): Release | undefined {
  return previous.get(platform.os + "-" + platform.arch);
}

export function selectRelease(platform: Platform = host): Release {
  const release = releases.get(platform.os + "-" + platform.arch);
  requireValue(
    release,
    "unsupported_platform",
    "Managed llama.cpp supports macOS arm64/x64 and CPU x64 on Linux/Windows; compilation is not available.",
  );
  return release;
}
