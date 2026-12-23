# Run with /bin/sh. Never evaluate the Go directory or source an existing profile.
set -eu
bin=$GBL_INSTALL_BIN
case "$bin" in
    *:*|*'
'*|*"$(printf '\r')"*) echo 'Invalid Go directory for PATH.' >&2; exit 1 ;;
    /*) ;;
    *) echo 'Go installation directory must be absolute.' >&2; exit 1 ;;
esac
case ":$PATH:" in *":$bin:"*) exit 0 ;; esac

PATH=/usr/bin:/bin
umask 077
changed=false
append_entry() {
    case "$1" in /*) ;; *) echo 'Shell profile must be absolute.' >&2; exit 1 ;; esac
    if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then
        echo "Cannot edit non-regular profile $1" >&2
        exit 1
    fi
    if [ -f "$1" ]; then
        if grep -Fqx "$entry" "$1"; then
            return
        else
            [ "$?" = 1 ] || exit 1
        fi
    else
        mkdir -p "$(dirname "$1")"
    fi
    printf '\n# GBL CLI\n%s\n' "$entry" >> "$1"
    changed=true
}

# Quote literal single quotes before writing shell source. Guard nested login / interactive shells.
quoted=$(printf '%s' "$bin" | sed "s/'/'\\\\''/g")
entry="case \":\$PATH:\" in *:'$quoted':*) ;; *) export PATH=\"\${PATH:+\$PATH:}\"'$quoted' ;; esac"
shell=${SHELL:-unknown}
case "${shell##*/}" in
    bash)
        login="$HOME/.profile"
        for file in "$HOME/.bash_profile" "$HOME/.bash_login"; do
            if [ -e "$file" ] || [ -L "$file" ]; then login=$file; break; fi
        done
        append_entry "$HOME/.bashrc"
        append_entry "$login"
        ;;
    zsh) append_entry "${ZDOTDIR:-$HOME}/.zshrc" ;;
    fish)
        quoted=$(printf '%s' "$bin" | sed -e 's/\\/\\\\/g' -e "s/'/\\\\'/g")
        entry="contains -- '$quoted' \$PATH; or set -gx PATH \$PATH '$quoted'"
        append_entry "${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/gbl.fish"
        ;;
    sh|dash|ksh) append_entry "$HOME/.profile" ;;
    *) echo "Automatic PATH setup is unavailable for $shell." >&2; exit 1 ;;
esac
if [ "$changed" = true ]; then echo updated; fi
