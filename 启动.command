#!/bin/zsh -f
# Finder may start with a different PATH. Do not source the user's shell files.
cd -- "${0:A:h}" || exit 1
typeset -U path
path=("$HOME/.local/bin" $path /opt/homebrew/bin /usr/local/bin "$HOME"/.nvm/versions/node/v*/bin(NOn))

if ! command -v codex-profile >/dev/null; then
  print -u2 '未找到 codex-profile，请从可以运行它的终端启动 node server.js。'
  exit 1
fi
for dir in $path; do
  if [[ -x "$dir/node" ]] && "$dir/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 && typeof URL.parse === "function" ? 0 : 1)'; then
    path=("$dir" $path)
    if [[ "${1:-}" == --phone ]]; then
      exec "$dir/node" phone.js
    fi
    if [[ "${1:-}" == --no-open ]]; then
      exec "$dir/node" server.js
    fi
    exec "$dir/node" server.js --open
  fi
done
print -u2 '请先安装 Node.js 22.4 或更新版本。'
exit 1
